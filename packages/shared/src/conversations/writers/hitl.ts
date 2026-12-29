import { z } from "zod";

import { discordSnowflake, inputRequestId } from "../../formats.ts";
import { encodeStored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import { decodeStored, evalFlag } from "../io.ts";
import { hitlClaimKey, renderIntentKey, resetKey } from "../keys.ts";

/**
 * Keep the claim beyond both ten-second forwarding attempts. A timeout can
 * mean Eve already started the turn. Let the claim expire naturally so an
 * immediate retry cannot forward a second answer.
 */
const FORWARDING_TTL_MS = 90 * 1_000;

/** Once answered, the claim is a record and outlives any plausible re-click. */
const ANSWERED_TTL_SECONDS = 7 * 24 * 60 * 60;

const approvalReceipt = z.object({
  userId: discordSnowflake,
  approved: z.boolean(),
  prompt: z.string().min(1).max(2000),
});

const hitlClaimSchema = z.object({
  revision: z.int().positive(),
  requestId: inputRequestId,
  receipt: approvalReceipt.optional(),
  interactionId: z.string().min(1).max(32),
  status: z.enum(["forwarding", "accepted"]),
});

const CLAIM = `
-- hitl:claim
if redis.call("GET", KEYS[3]) then return "stale" end
local raw = redis.call("GET", KEYS[1])
if not raw then return "stale" end
local intent = cjson.decode(raw)
if intent.phase ~= "streaming" or tonumber(intent.revision) ~= tonumber(ARGV[1]) then return "stale" end
if intent.continuationKey ~= ARGV[7] then return "stale" end
local requests = intent.inputRequests
local request = requests and requests[tonumber(ARGV[2]) + 1]
if not request then return "stale" end
if request.requestId ~= ARGV[3] or request.recipientUserId ~= ARGV[4] then return "stale" end

local existing = redis.call("GET", KEYS[2])
-- A claim on an older revision does not hold: the question it answered is gone.
if existing and tonumber(cjson.decode(existing).revision) >= tonumber(ARGV[1]) then
  return "taken"
end
-- Bounded, so a forward that dies mid-flight gives the question back rather than
-- holding it for a week.
redis.call("SET", KEYS[2], ARGV[5], "PX", tonumber(ARGV[6]))
return "acquired"
`;

const ACCEPT = `
-- hitl:accept
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local claim = cjson.decode(raw)
if claim.interactionId ~= ARGV[1] or tonumber(claim.revision) ~= tonumber(ARGV[2]) then
  return 0
end
claim.status = "accepted"
redis.call("SET", KEYS[1], cjson.encode(claim), "EX", tonumber(ARGV[3]))
return 1
`;

export interface HitlClaimInput {
  readonly dispatchId: string;
  readonly continuationKey: string;
  readonly revision: number;
  readonly requestIndex: number;
  readonly requestId: string;
  readonly recipientUserId: string;
  readonly interactionId: string;
  readonly receipt?: z.output<typeof approvalReceipt> | undefined;
}

/** `taken` means another click won. `stale` means the question changed. */
export type HitlClaim = "acquired" | "taken" | "stale";

/**
 * Allow only the first answer to each render revision. A later revision can
 * ask a follow-up question even if it reuses the same request ID.
 */
export class HitlWriter {
  private readonly redis: Pick<RedisClient, "get" | "eval">;

  constructor(redis: Pick<RedisClient, "get" | "eval">) {
    this.redis = redis;
  }

  /** Reconcile a card when the renderer runs before or after the click handler. */
  async latest(dispatchId: string) {
    const value = await this.redis.get(hitlClaimKey(dispatchId));
    return decodeStored(hitlClaimSchema, "approval claim", value);
  }

  /** Take the right to answer this question, or say why not. */
  async claim(input: HitlClaimInput): Promise<HitlClaim> {
    const raw: unknown = await this.redis.eval(
      CLAIM,
      [
        renderIntentKey(input.dispatchId),
        hitlClaimKey(input.dispatchId),
        resetKey(input.continuationKey),
      ],
      [
        input.revision,
        input.requestIndex,
        input.requestId,
        input.recipientUserId,
        encodeStored(hitlClaimSchema, {
          revision: input.revision,
          requestId: input.requestId,
          interactionId: input.interactionId,
          receipt: input.receipt,
          status: "forwarding",
        }),
        FORWARDING_TTL_MS,
        input.continuationKey,
      ],
    );
    const known = z.enum(["acquired", "taken", "stale"]).safeParse(raw);
    return known.success ? known.data : "stale";
  }

  /** Record the answer once Eve accepts it. */
  async accept(dispatchId: string, revision: number, interactionId: string): Promise<boolean> {
    return evalFlag(
      this.redis,
      ACCEPT,
      [hitlClaimKey(dispatchId)],
      [interactionId, revision, ANSWERED_TTL_SECONDS],
    );
  }
}
