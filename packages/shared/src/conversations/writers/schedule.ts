import { panic } from "better-result";
import { z } from "zod";

import { InvariantViolated } from "../../errors.ts";
import { encodeStored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import type { ScheduledFirePayload } from "../../wire.ts";
import { evalFlag } from "../io.ts";
import { scheduledFireReceiptKey } from "../keys.ts";

/** Long enough to cover a fire in flight, short enough that a crash frees it. */
const CLAIM_TTL_MS = 2 * 60_000;
/** The accepted receipt outlives any plausible re-fire of the same occurrence. */
const RECEIPT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Retries must match every identity field of the original occurrence. */
const identitySchema = z.object({
  scheduleId: z.uuid(),
  ownerId: z.string().min(1).max(32),
  channelId: z.string().min(1).max(32),
  actionType: z.string().min(1).max(64),
});

type OccurrenceIdentity = z.output<typeof identitySchema>;

const receiptSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("forwarding"),
    claimToken: z.string().min(1).max(128),
    ...identitySchema.shape,
  }),
  z.object({ status: z.literal("accepted"), ...identitySchema.shape }),
]);

const CLAIM = `
-- schedule:claim
local raw = redis.call("GET", KEYS[1])
if raw then
  local current = cjson.decode(raw)
  if current.scheduleId ~= ARGV[1]
    or current.ownerId ~= ARGV[2]
    or current.channelId ~= ARGV[3]
    or current.actionType ~= ARGV[4]
  then
    return "conflict"
  end
  return current.status == "accepted" and "accepted" or "in-progress"
end
redis.call("SET", KEYS[1], ARGV[5], "PX", tonumber(ARGV[6]), "NX")
return "claimed"
`;

const COMPLETE = `
-- schedule:complete
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local current = cjson.decode(raw)
if current.status ~= "forwarding" or current.claimToken ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
return 1
`;

const RELEASE = `
-- schedule:release
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local current = cjson.decode(raw)
if current.status ~= "forwarding" or current.claimToken ~= ARGV[1] then return 0 end
redis.call("DEL", KEYS[1])
return 1
`;

/** `accepted` means this occurrence already ran and must not run again. */
export type ScheduleClaim = "claimed" | "in-progress" | "accepted";

/**
 * Deduplicate scheduled fires across retries, overlapping ticks and restarts.
 * A collision on the occurrence ID must never dispatch a different task.
 */
export class ScheduleWriter {
  private readonly redis: Pick<RedisClient, "eval">;

  constructor(redis: Pick<RedisClient, "eval">) {
    this.redis = redis;
  }

  /** Take the right to fire this occurrence, or say why not. */
  async claim(payload: ScheduledFirePayload, claimToken: string): Promise<ScheduleClaim> {
    const raw: unknown = await this.redis.eval(
      CLAIM,
      [scheduledFireReceiptKey(payload.occurrenceId)],
      [
        payload.scheduleId,
        payload.ownerId,
        payload.channelId,
        payload.actionType,
        encodeStored(receiptSchema, { status: "forwarding", claimToken, ...identityOf(payload) }),
        CLAIM_TTL_MS,
      ],
    );
    if (raw === "conflict") {
      const conflict = new InvariantViolated({
        invariant: "one occurrence id names one scheduled occurrence",
        detail: "its durable receipt describes a different schedule, owner, channel, or action",
      });
      return panic(conflict.message, conflict);
    }
    const known = z.enum(["claimed", "in-progress", "accepted"]).safeParse(raw);
    // Treat unknown replies as busy to avoid running the same occurrence twice.
    return known.success ? known.data : "in-progress";
  }

  /** Record success so a retry skips this occurrence. */
  async complete(payload: ScheduledFirePayload, claimToken: string): Promise<boolean> {
    return evalFlag(
      this.redis,
      COMPLETE,
      [scheduledFireReceiptKey(payload.occurrenceId)],
      [
        claimToken,
        encodeStored(receiptSchema, { status: "accepted", ...identityOf(payload) }),
        RECEIPT_TTL_SECONDS,
      ],
    );
  }

  /** Give the claim back after a fire that failed, so a retry can take it. */
  async release(occurrenceId: string, claimToken: string): Promise<boolean> {
    return evalFlag(this.redis, RELEASE, [scheduledFireReceiptKey(occurrenceId)], [claimToken]);
  }
}

function identityOf(payload: ScheduledFirePayload): OccurrenceIdentity {
  return {
    scheduleId: payload.scheduleId,
    ownerId: payload.ownerId,
    channelId: payload.channelId,
    actionType: payload.actionType,
  };
}
