/**
 * @fileoverview Atomic transitions for the Redis delivery queue and active turn.
 * Each update checks ownership and calls `writeRecord` with `KEEPTTL`.
 * A bare `SET` would remove the expiry that `claim` installs.
 */

import { panic, Result } from "better-result";
import { z } from "zod";

import { InvalidInput, Transient } from "../../errors.ts";
import type { RedisClient } from "../../redis/client.ts";
import type { DeliveryPayload, MessagePayload, ParkedPayload } from "../../wire.ts";
import { decodeDeliveryPayload } from "../../wire.ts";
import { evalFlag, redisValue } from "../io.ts";
import {
  activeKey,
  AGENT_READY_SET_KEY,
  AGENT_RENDER_READY_SET_KEY,
  AGENT_RENDER_WATCH_KEY,
  executionKey,
  parkedKey,
  pendingKey,
  QUEUE_INDEX_KEY,
  queueMember,
  renderClaimKey,
  renderIntentKey,
  renderMember,
  renderOutcomeKey,
  renderRepaintKey,
  renderTargetKey,
  renderWatchKey,
  renderWritesKey,
  renderProjectionKey,
  resetKey,
  resetPendingKey,
  seenKey,
} from "../keys.ts";
import { LeaseDuration, RECORD_TTL_MS } from "../lease.ts";
import { DeliveryReader } from "../readers/delivery.ts";
import { DELIVERY_RECORD_LUA } from "../records/delivery.ts";
import { RENDER_TTL_SECONDS, renderTargetFor } from "../records/render.ts";

/** Keep completed message IDs through the Discord retry window. */
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Limit how long an abandoned reset can block new work. A normal reset
 * needs two round trips and eight seconds to drain the active turn.
 */
const RESET_BARRIER_TTL_SECONDS = 5 * 60;

/** Let `drainShadow` recover diverted messages within the delivery lifetime. */
const SHADOW_TTL_SECONDS = RECORD_TTL_MS / 1_000;

/** Synthetic turn ids, so an intent this layer authored is distinguishable. */
const EXPIRY_TURN_ID = "delivery-lease-lapsed";
const RECOVERY_TURN_ID = "delivery-unacknowledged";

const EXPIRY_TEXT = "I timed out before I could finish.";
const EXPIRY_FOOTER = "Check what went through, then resend anything I missed.";
/** Exported because the bot renders the same notice when it refuses a delivery. */
export const RECOVERY_TEXT =
  "I couldn't tell if your request started. I stopped to avoid running it twice.";
export const RECOVERY_FOOTER =
  "React ✅ here to reset the conversation or start a new thread. Check what went through before retrying.";

/**
 * Recover messages if the reset barrier expires before commit.
 * Both enqueue and claim drain the shadow queue first to preserve arrival order.
 */
const DRAIN_SHADOW_LUA = `
local function drainShadow(pendingKey, shadowKey)
  local waiting = redis.call("LRANGE", shadowKey, 0, -1)
  if #waiting == 0 then return 0 end
  for _, entry in ipairs(waiting) do redis.call("RPUSH", pendingKey, entry) end
  redis.call("DEL", shadowKey)
  return #waiting
end
`;

const ENQUEUE = `
${DRAIN_SHADOW_LUA}
-- delivery:enqueue
local firstSighting = redis.call("SADD", KEYS[3], ARGV[2])
redis.call("EXPIRE", KEYS[3], tonumber(ARGV[4]))
if firstSighting == 0 then return 0 end
-- A reset in flight diverts new work to a shadow queue, so the cutover can
-- clear what it is replacing without discarding what arrived meanwhile.
if redis.call("GET", KEYS[5]) then
  redis.call("RPUSH", KEYS[6], ARGV[1])
  -- Bounded even so: the drain is what recovers these, and this is what stops
  -- them outliving every process that could have run it.
  redis.call("EXPIRE", KEYS[6], tonumber(ARGV[7]))
else
  drainShadow(KEYS[1], KEYS[6])
  redis.call("RPUSH", KEYS[1], ARGV[1])
end
-- Advertised either way. A diverted conversation still has to be visited, or
-- nothing is watching when the barrier lapses; the sweep's visit costs one GET
-- while the barrier stands, because claim refuses on its first line.
redis.call("SADD", KEYS[2], ARGV[3])
redis.call("SET", KEYS[4], ARGV[5], "EX", tonumber(ARGV[6]))
return 1
`;

const CLAIM = `
${DELIVERY_RECORD_LUA}
${DRAIN_SHADOW_LUA}
-- delivery:claim
if redis.call("GET", KEYS[4]) then return nil end
-- Nothing may have arrived since the barrier lapsed, so this is the other half
-- of the recovery: the sweep visits, and what was diverted goes back on the queue.
drainShadow(KEYS[1], KEYS[5])
local raw = redis.call("GET", KEYS[2])
if raw then
  local record = cjson.decode(raw)
  -- Anything past the handoff belongs to a running turn; only the turn lease
  -- releases those, never a competing claim.
  if record.phase ~= "claimed" then return nil end
  if leaseHeld(record.handoff, ARGV[1], ARGV[2]) then return record.deliveryRaw end
  if not leaseAvailable(record.handoff, ARGV[2]) then return nil end
  record.handoff = { holder = ARGV[1], expiresAtMs = tonumber(ARGV[3]) }
  writeRecord(KEYS[2], record)
  return record.deliveryRaw
end
local deliveryRaw = redis.call("LPOP", KEYS[1])
if not deliveryRaw then
  -- Nothing queued: drop the advertisement so the sweep stops visiting.
  redis.call("SREM", KEYS[3], ARGV[4])
  return nil
end
local delivery = cjson.decode(deliveryRaw)
redis.call("SET", KEYS[2], cjson.encode({
  phase = "claimed",
  dispatchId = delivery.dispatchId,
  messageId = delivery.messageId,
  sessionId = "",
  handoff = { holder = ARGV[1], expiresAtMs = tonumber(ARGV[3]) },
  turn = { holder = delivery.dispatchId, expiresAtMs = tonumber(ARGV[5]) },
  deliveryRaw = deliveryRaw
}), "PX", tonumber(ARGV[6]))
return deliveryRaw
`;

const REFRESH_TURN = `
${DELIVERY_RECORD_LUA}
-- delivery:refresh-turn
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
-- Fenced on the delivery rather than the conversation: a follower left over
-- from a turn that has moved on must not hold the one that replaced it.
if record.turn.holder ~= ARGV[1] then return 0 end
if record.phase ~= "live" then return 0 end
record.turn.expiresAtMs = tonumber(ARGV[2]) + tonumber(ARGV[3])
writeRecord(KEYS[1], record)
return 1
`;

/**
 * Both the bot and the agent can confirm a delivery. The bot holds the
 * handoff token and the agent holds the ingress token. Check the dispatch
 * and message IDs because both processes share those identifiers.
 */
const CONFIRM_SESSION = `
${DELIVERY_RECORD_LUA}
-- delivery:confirm-session
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[1] or record.messageId ~= ARGV[2] then return 0 end
if record.phase ~= "live" and record.phase ~= "parked" then return 0 end
if record.sessionId ~= "" and record.sessionId ~= ARGV[3] then return 0 end
record.sessionId = ARGV[3]
writeRecord(KEYS[1], record)
return 1
`;

/**
 * Decide whether this process can send the delivery to Eve.
 * Eve cannot tell us whether a previous attempt already started the turn.
 */
const MARK_LIVE = `
${DELIVERY_RECORD_LUA}
-- delivery:mark-live
if redis.call("GET", KEYS[2]) then return "resetting" end
local raw = redis.call("GET", KEYS[1])
if not raw then return "stale" end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[1] or record.messageId ~= ARGV[2] then return "stale" end
-- Already acknowledged: a retry of the same delivery is answered from the
-- record rather than run again.
if record.sessionId ~= "" then return "accepted:" .. record.sessionId end
if record.phase == "claimed" then
  record.phase = "live"
  record.ingress = { holder = ARGV[3], expiresAtMs = tonumber(ARGV[4]) }
  writeRecord(KEYS[1], record)
  return "start"
end
if record.phase == "live" then
  -- Live, unacknowledged, and nobody is holding the ingress slot: whoever took
  -- it never came back, and nobody can tell whether eve began the turn. Held
  -- rather than retried, because retrying might run it twice.
  if leaseAvailable(record.ingress, ARGV[5]) then
    record.phase = "recovery-required"
    writeRecord(KEYS[1], record)
    return "recovery-required"
  end
  return "in-progress"
end
if record.phase == "recovery-required" then return "recovery-required" end
return "in-progress"
`;

const RELEASE_INGRESS = `
${DELIVERY_RECORD_LUA}
-- delivery:release-ingress
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if not record.ingress or record.ingress.holder ~= ARGV[1] then return 0 end
record.ingress = nil
writeRecord(KEYS[1], record)
return 1
`;

/**
 * Release the conversation only after the bot records the final render
 * outcome. Independent sweeps can run in any order.
 */
const COMPLETE = `
-- delivery:complete
local marker = redis.call("GET", KEYS[2])
if not marker then return 0 end
local parked = cjson.decode(marker)
if parked.messageId ~= ARGV[1] or parked.sessionId ~= ARGV[2]
  or parked.dispatchId ~= ARGV[3] or parked.eveTurnId ~= ARGV[4] then
  return -1
end
local outcome = redis.call("GET", KEYS[6])
if outcome ~= "applied" and outcome ~= "discarded" then return -2 end
local raw = redis.call("GET", KEYS[1])
if not raw then
  redis.call("DEL", KEYS[2])
  redis.call("SREM", KEYS[5], ARGV[5])
  return 0
end
local record = cjson.decode(raw)
if record.phase ~= "parked" then return -1 end
if record.messageId ~= ARGV[1] or record.dispatchId ~= ARGV[3] then return -1 end
if record.sessionId ~= "" and record.sessionId ~= ARGV[2] then return -1 end
if record.eveTurnId ~= ARGV[4] then return -1 end
redis.call("DEL", KEYS[1], KEYS[2])
redis.call("SREM", KEYS[5], ARGV[5])
if redis.call("LLEN", KEYS[3]) == 0 and redis.call("LLEN", KEYS[7]) == 0 then
  redis.call("SREM", KEYS[4], ARGV[5])
end
return 1
`;

/** Publish a visible failure when a delivery expires or needs recovery. */
const ANNOUNCE_FAILURE_LUA = `
local function announceFailure(intentKey, readySet, member, record, eveTurnId, text, footer, ttl)
  local delivery = cjson.decode(record.deliveryRaw)
  local currentRaw = redis.call("GET", intentKey)
  local revision = 1
  if currentRaw then
    local current = cjson.decode(currentRaw)
    -- A terminal answer may already be sealed on Discord.
    if current.phase ~= "streaming" then return false end
    revision = tonumber(current.revision) + 1
  end
  local intent = {
    dispatchId = record.dispatchId,
    continuationKey = delivery.continuationKey,
    messageId = record.messageId,
    sessionId = record.sessionId ~= "" and record.sessionId or eveTurnId,
    eveTurnId = eveTurnId,
    revision = revision,
    phase = "failed",
    text = text,
    activity = "",
    footer = footer
  }
  if delivery.traceparent then intent.traceparent = delivery.traceparent end
  redis.call("SET", intentKey, cjson.encode(intent), "EX", tonumber(ttl))
  redis.call("SADD", readySet, member)
  return true
end
`;

/** Expire the turn after a full lease period with no evidence of progress. */
const EXPIRE = `
${DELIVERY_RECORD_LUA}
${ANNOUNCE_FAILURE_LUA}
-- delivery:expire
if redis.call("GET", KEYS[2]) then return nil end
local raw = redis.call("GET", KEYS[1])
if not raw then return nil end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[8] or not leaseAvailable(record.turn, ARGV[4]) then return nil end
announceFailure(KEYS[3], KEYS[4], ARGV[6], record, ARGV[1], ARGV[2], ARGV[3], ARGV[7])
redis.call("DEL", KEYS[1], KEYS[5])
redis.call("SREM", KEYS[8], ARGV[5])
if redis.call("LLEN", KEYS[6]) == 0 and redis.call("LLEN", KEYS[9]) == 0 then
  redis.call("SREM", KEYS[7], ARGV[5])
end
return record.deliveryRaw
`;

/** Report a missing acknowledgement once, even if every sweep finds it. */
const RECOVER = `
${DELIVERY_RECORD_LUA}
${ANNOUNCE_FAILURE_LUA}
-- delivery:recover
if redis.call("GET", KEYS[2]) then return nil end
local raw = redis.call("GET", KEYS[1])
if not raw then return nil end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[6] or record.phase ~= "recovery-required" then return nil end
announceFailure(KEYS[3], KEYS[4], ARGV[4], record, ARGV[1], ARGV[2], ARGV[3], ARGV[5])
if record.recoveryReported then return nil end
record.recoveryReported = true
writeRecord(KEYS[1], record)
return record.deliveryRaw
`;

const UNADVERTISE = `
-- delivery:unadvertise
if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
return redis.call("SREM", KEYS[2], ARGV[1])
`;

const BEGIN_RESET = `
-- delivery:begin-reset
local existing = redis.call("GET", KEYS[1])
if existing then return existing end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]))
return ARGV[1]
`;

const COMMIT_RESET = `
-- delivery:commit-reset
if redis.call("GET", KEYS[5]) ~= ARGV[1] then return 0 end
-- A routed reset must retire the session on its original owner before releasing the queue.
local binding = redis.call("GET", KEYS[8])
if binding then
  local valid, owner = pcall(cjson.decode, binding)
  if not valid or type(owner) ~= "table" or owner.generation ~= ARGV[1] or owner.sessionId then return 0 end
end
-- Invalidate both queued paints and leases already held by a renderer.
local active = redis.call("GET", KEYS[3])
if active then
  local valid, record = pcall(cjson.decode, active)
  if not valid or type(record) ~= "table" or record.dispatchId ~= ARGV[3] then return 0 end
end
if ARGV[3] ~= "" then
  redis.call("SREM", KEYS[9], ARGV[4])
  redis.call("DEL", KEYS[10], KEYS[11], KEYS[12], KEYS[13], KEYS[14])
  redis.call("ZREM", KEYS[15], ARGV[4])
  redis.call("EXPIRE", KEYS[16], tonumber(ARGV[5]))
  redis.call("EXPIRE", KEYS[17], tonumber(ARGV[5]))
end
redis.call("DEL", KEYS[1], KEYS[3], KEYS[4])
redis.call("SREM", KEYS[6], ARGV[2])
redis.call("SREM", KEYS[7], ARGV[2])
-- What arrived during the reset survives it, and is re-advertised only if there
-- is actually something to claim.
local waiting = redis.call("LRANGE", KEYS[2], 0, -1)
for _, entry in ipairs(waiting) do redis.call("RPUSH", KEYS[1], entry) end
redis.call("DEL", KEYS[2], KEYS[5])
if #waiting > 0 then redis.call("SADD", KEYS[6], ARGV[2]) end
return 1
`;

export interface ClaimedDelivery {
  readonly payload: DeliveryPayload;
  readonly claimToken: string;
}

/** What `complete` did, in the caller's vocabulary rather than a Lua number. */
export type CompletionStatus = "completed" | "missing" | "pending" | "stale";

/**
 * A `start` result grants the caller the ingress lease. Pass `attempt` to
 * `releaseIngress` when Eve replies or later attempts must wait for expiry.
 */
export type Admission =
  | { readonly status: "start"; readonly attempt: string }
  | { readonly status: "accepted"; readonly sessionId: string }
  | { readonly status: "in-progress" | "recovery-required" | "resetting" | "stale" };

/**
 * Parse the session ID from the same reply as `accepted` to avoid a second
 * read that could race with another delivery.
 */
function readAdmission(raw: unknown, attempt: string): Admission {
  const [status = "", sessionId = ""] = z.string().safeParse(raw).data?.split(":", 2) ?? [];
  if (status === "start") return { status: "start", attempt };
  if (status === "accepted" && sessionId !== "") return { status: "accepted", sessionId };
  const known = z
    .enum(["in-progress", "recovery-required", "resetting", "stale"])
    .safeParse(status);
  return { status: known.success ? known.data : "stale" };
}

/** Queue deliveries and enforce ownership across handoff, recovery and reset. */
export class DeliveryWriter {
  private readonly redis: RedisClient;
  private readonly reader: DeliveryReader;

  constructor(redis: RedisClient) {
    this.redis = redis;
    this.reader = new DeliveryReader(redis);
  }

  /**
   * Deduplicate Discord retries by message ID. Store the new dispatch ID and
   * render target together so every delivery has a destination.
   */
  async enqueue(payload: MessagePayload): Promise<boolean> {
    const delivery: DeliveryPayload = { ...payload, dispatchId: crypto.randomUUID() };
    return evalFlag(
      this.redis,
      ENQUEUE,
      [
        pendingKey(payload.continuationKey),
        QUEUE_INDEX_KEY,
        seenKey(payload.continuationKey),
        renderTargetKey(delivery.dispatchId),
        resetKey(payload.continuationKey),
        resetPendingKey(payload.continuationKey),
      ],
      [
        JSON.stringify(delivery),
        payload.messageId,
        queueMember(payload.continuationKey),
        SEEN_TTL_SECONDS,
        JSON.stringify(renderTargetFor(delivery)),
        RENDER_TTL_SECONDS,
        SHADOW_TTL_SECONDS,
      ],
    );
  }

  /** Take the next delivery, or renew a handoff this caller already holds. */
  async claim(continuationKey: string): Promise<Result<ClaimedDelivery | undefined, InvalidInput>> {
    const claimToken = crypto.randomUUID();
    const now = Date.now();
    const raw: unknown = await this.redis.eval(
      CLAIM,
      [
        pendingKey(continuationKey),
        activeKey(continuationKey),
        QUEUE_INDEX_KEY,
        resetKey(continuationKey),
        resetPendingKey(continuationKey),
      ],
      [
        claimToken,
        now,
        now + LeaseDuration.Handoff,
        queueMember(continuationKey),
        now + LeaseDuration.Turn,
        RECORD_TTL_MS,
      ],
    );
    if (raw === null || raw === undefined) return Result.ok(undefined);
    const decoded = decodeDeliveryPayload(redisValue(raw));
    return Result.isError(decoded) ? decoded : Result.ok({ payload: decoded.value, claimToken });
  }

  /** Extend the active turn on progress. Stop if a newer delivery owns it. */
  async refreshTurn(continuationKey: string, dispatchId: string): Promise<boolean> {
    return evalFlag(
      this.redis,
      REFRESH_TURN,
      [activeKey(continuationKey)],
      [dispatchId, Date.now(), LeaseDuration.Turn],
    );
  }

  /** Record the Eve session for the delivery that both processes share. */
  async confirmSession(
    continuationKey: string,
    dispatchId: string,
    messageId: string,
    sessionId: string,
  ): Promise<boolean> {
    return evalFlag(
      this.redis,
      CONFIRM_SESSION,
      [activeKey(continuationKey)],
      [dispatchId, messageId, sessionId],
    );
  }

  /**
   * Check admission before sending the delivery to Eve. On a retry, `accepted`
   * returns the original session so the caller can skip the turn.
   */
  async markLive(
    continuationKey: string,
    dispatchId: string,
    messageId: string,
  ): Promise<Admission> {
    const attempt = crypto.randomUUID();
    const now = Date.now();
    const raw: unknown = await this.redis.eval(
      MARK_LIVE,
      [activeKey(continuationKey), resetKey(continuationKey)],
      [dispatchId, messageId, attempt, now + LeaseDuration.Ingress, now],
    );
    return readAdmission(raw, attempt);
  }

  /** Release the ingress slot after any response from Eve. */
  async releaseIngress(continuationKey: string, attempt: string): Promise<boolean> {
    return evalFlag(this.redis, RELEASE_INGRESS, [activeKey(continuationKey)], [attempt]);
  }

  /** Release the conversation. Refuses until the terminal paint is durable. */
  async complete(parked: ParkedPayload): Promise<CompletionStatus> {
    const outcome = Number(
      await this.redis.eval(
        COMPLETE,
        [
          activeKey(parked.continuationKey),
          parkedKey(parked.continuationKey),
          pendingKey(parked.continuationKey),
          QUEUE_INDEX_KEY,
          AGENT_READY_SET_KEY,
          renderOutcomeKey(parked.dispatchId),
          resetPendingKey(parked.continuationKey),
        ],
        [
          parked.messageId,
          parked.sessionId,
          parked.dispatchId,
          parked.eveTurnId,
          queueMember(parked.continuationKey),
        ],
      ),
    );
    switch (outcome) {
      case 1: {
        return "completed";
      }
      case -1: {
        return "stale";
      }
      case -2: {
        return "pending";
      }
      default: {
        return "missing";
      }
    }
  }

  /**
   * Announce a stalled turn and return the delivery for reporting.
   * Read the dispatch ID first because Redis requires the intent key in `KEYS`.
   */
  async expire(
    continuationKey: string,
  ): Promise<Result<DeliveryPayload | undefined, InvalidInput>> {
    const dispatchId = (await this.reader.read(continuationKey))?.dispatchId;
    if (dispatchId === undefined) return Result.ok(undefined);
    return this.abandoned(
      EXPIRE,
      [
        activeKey(continuationKey),
        resetKey(continuationKey),
        renderIntentKey(dispatchId),
        AGENT_RENDER_READY_SET_KEY,
        parkedKey(continuationKey),
        pendingKey(continuationKey),
        QUEUE_INDEX_KEY,
        AGENT_READY_SET_KEY,
        resetPendingKey(continuationKey),
      ],
      [
        EXPIRY_TURN_ID,
        EXPIRY_TEXT,
        EXPIRY_FOOTER,
        Date.now(),
        queueMember(continuationKey),
        renderMember(dispatchId),
        RENDER_TTL_SECONDS,
        dispatchId,
      ],
    );
  }

  /** Report a delivery once if the agent never acknowledges it. */
  async recover(
    continuationKey: string,
    dispatchId: string,
  ): Promise<Result<DeliveryPayload | undefined, InvalidInput>> {
    return this.abandoned(
      RECOVER,
      [
        activeKey(continuationKey),
        resetKey(continuationKey),
        renderIntentKey(dispatchId),
        AGENT_RENDER_READY_SET_KEY,
      ],
      [
        RECOVERY_TURN_ID,
        RECOVERY_TEXT,
        RECOVERY_FOOTER,
        renderMember(dispatchId),
        RENDER_TTL_SECONDS,
        dispatchId,
      ],
    );
  }

  /** Decode the delivery abandoned by expiry or recovery, if any. */
  private async abandoned(
    script: string,
    keys: readonly string[],
    argv: readonly (string | number)[],
  ): Promise<Result<DeliveryPayload | undefined, InvalidInput>> {
    const raw: unknown = await this.redis.eval(script, [...keys], [...argv]);
    if (raw === null || raw === undefined) return Result.ok(undefined);
    return decodeDeliveryPayload(redisValue(raw));
  }

  /**
   * Install a reset barrier. Retries reuse its token so the same reset can
   * complete the cutover after a lost reply.
   */
  async beginReset(continuationKey: string): Promise<string> {
    const raw: unknown = await this.redis.eval(
      BEGIN_RESET,
      [resetKey(continuationKey)],
      [crypto.randomUUID(), RESET_BARRIER_TTL_SECONDS],
    );
    const owner = z.string().min(1).safeParse(raw);
    if (!owner.success) {
      const failure = new Transient({
        operation: "install the reset barrier",
        detail: "Redis returned no barrier token",
      });
      return panic(failure.message, failure);
    }
    return owner.data;
  }

  /** Remove a stale reconciliation entry when the parked marker disappears. */
  async unadvertise(continuationKey: string): Promise<void> {
    await this.redis.eval(
      UNADVERTISE,
      [parkedKey(continuationKey), AGENT_READY_SET_KEY],
      [queueMember(continuationKey)],
    );
  }

  /**
   * Clear the old conversation and restore messages that arrived during reset
   * from the shadow queue, in order.
   */
  async commitReset(continuationKey: string, resetId: string): Promise<boolean> {
    const dispatchId = (await this.reader.read(continuationKey))?.dispatchId;
    return evalFlag(
      this.redis,
      COMMIT_RESET,
      [
        pendingKey(continuationKey),
        resetPendingKey(continuationKey),
        activeKey(continuationKey),
        parkedKey(continuationKey),
        resetKey(continuationKey),
        QUEUE_INDEX_KEY,
        AGENT_READY_SET_KEY,
        executionKey(continuationKey),
        AGENT_RENDER_READY_SET_KEY,
        ...(dispatchId === undefined
          ? []
          : [
              renderIntentKey(dispatchId),
              renderClaimKey(dispatchId),
              renderRepaintKey(dispatchId),
              renderWritesKey(dispatchId),
              renderWatchKey(dispatchId),
              AGENT_RENDER_WATCH_KEY,
              renderTargetKey(dispatchId),
              renderProjectionKey(dispatchId),
            ]),
      ],
      [
        resetId,
        queueMember(continuationKey),
        dispatchId ?? "",
        dispatchId === undefined ? "" : renderMember(dispatchId),
        RENDER_TTL_SECONDS,
      ],
    );
  }
}
