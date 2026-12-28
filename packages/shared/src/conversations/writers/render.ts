/**
 * @fileoverview Coordinate the agent and Discord renderer by dispatch revision.
 * The agent publishes each frame and renews the delivery lease in one script.
 * The bot holds a separate paint lease and saves progress after each Discord
 * write so retries can reuse the messages that already exist.
 */

import { panic } from "better-result";
import { z } from "zod";

import { encodeStored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import type { ParkedPayload, RenderIntent } from "../../wire.ts";
import { evalFlag } from "../io.ts";
import {
  activeKey,
  AGENT_READY_SET_KEY,
  AGENT_RENDER_READY_SET_KEY,
  parkedKey,
  queueMember,
  renderClaimKey,
  renderIntentKey,
  renderMember,
  renderOutcomeKey,
  renderProjectionKey,
  renderTargetKey,
  taskControlKey,
} from "../keys.ts";
import { LeaseDuration, RECORD_TTL_MS } from "../lease.ts";
import { OFFER_CONTROLS_LUA, REVISION_LUA, type RenderControls } from "../records/cancellation.ts";
import { DELIVERY_RECORD_LUA } from "../records/delivery.ts";
import type { RenderProjection } from "../records/render.ts";
import { RENDER_TTL_SECONDS, renderProjectionSchema } from "../records/render.ts";

/**
 * Reject old revisions and conflicting content at the same revision.
 * Return the stored revision so a publisher can recover after a crash.
 * A streaming frame can never replace a terminal frame.
 */
const PUBLISH = `
${DELIVERY_RECORD_LUA}
${OFFER_CONTROLS_LUA}
-- render:publish
local raw = redis.call("GET", KEYS[3])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[6] or record.messageId ~= ARGV[7] then return 0 end
if record.phase ~= "live" then return 0 end
local current = redis.call("GET", KEYS[1])
if current then
  local decoded = cjson.decode(current)
  -- The one thing phase decides: a streaming frame may never overwrite a settled
  -- one, whatever the revisions say.
  if decoded.phase ~= "streaming" and ARGV[5] == "streaming" then return 0 end
  local stored = tonumber(decoded.revision)
  local wanted = tonumber(ARGV[1])
  if stored == wanted and current == ARGV[2] then return 2 end
  -- Otherwise the publisher's counter is behind what Redis holds. Answered with
  -- the stored revision, negated, so it can resync — refusing instead wedges the
  -- turn permanently, because the counter only advances on a publish that lands
  -- and every retry then re-attempts the same rejected number.
  if stored >= wanted then return -stored end
end
redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[4]))
if ARGV[10] == "1" then
  local intent = cjson.decode(ARGV[2])
  offerControls(KEYS[5], intent.sessionId, intent.eveTurnId, intent.phase, tonumber(ARGV[4]))
end
-- Proof of life. The turn holds its conversation for as long as it keeps
-- painting, and no longer — except while it is waiting on a person, when the
-- caller sends the longer duration because nothing will paint until they answer.
record.turn.expiresAtMs = tonumber(ARGV[8]) + tonumber(ARGV[9])
writeRecord(KEYS[3], record)
-- A new frame invalidates whatever the last one settled on.
redis.call("DEL", KEYS[4])
if redis.call("SADD", KEYS[2], ARGV[3]) == 1 then return 1 end
return 3
`;

/**
 * Park the delivery and commit its final frame together. A crash can leave
 * the agent behind Redis, so choose a revision above the last streaming
 * frame and return the actual revision to the agent.
 */
const SETTLE_AND_PARK = `
${DELIVERY_RECORD_LUA}
${OFFER_CONTROLS_LUA}
${REVISION_LUA}
-- render:settle-and-park
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local record = cjson.decode(raw)
if record.dispatchId ~= ARGV[1] or record.messageId ~= ARGV[2] then return -1 end
if record.phase ~= "live" and record.phase ~= "parked" then return -1 end
if record.sessionId ~= "" and record.sessionId ~= ARGV[3] then return -1 end
if record.phase == "parked" and record.eveTurnId and record.eveTurnId ~= ARGV[5] then return -1 end

local requestedRevision = tonumber(ARGV[7])
local settledRevision = requestedRevision
local desired = redis.call("GET", KEYS[4])
if desired then
  local decoded = cjson.decode(desired)
  local currentRevision = tonumber(decoded.revision)
  if decoded.phase == "streaming" then
    if currentRevision >= requestedRevision then
      settledRevision = currentRevision + 1
      redis.call("SET", KEYS[4], atRevision(ARGV[8], settledRevision), "EX", tonumber(ARGV[10]))
    else
      redis.call("SET", KEYS[4], ARGV[8], "EX", tonumber(ARGV[10]))
    end
  elseif currentRevision < requestedRevision then
    redis.call("SET", KEYS[4], ARGV[8], "EX", tonumber(ARGV[10]))
  elseif currentRevision == requestedRevision then
    if desired ~= ARGV[8] then return -2 end
  else
    settledRevision = currentRevision
  end
else
  redis.call("SET", KEYS[4], ARGV[8], "EX", tonumber(ARGV[10]))
end
redis.call("DEL", KEYS[6])
redis.call("SADD", KEYS[5], ARGV[9])
if ARGV[14] == "1" then
  local final = cjson.decode(redis.call("GET", KEYS[4]))
  offerControls(KEYS[7], final.sessionId, final.eveTurnId, final.phase, tonumber(ARGV[10]))
end

record.phase = "parked"
record.sessionId = ARGV[3]
record.eveTurnId = ARGV[5]
record.turn.expiresAtMs = tonumber(ARGV[11]) + tonumber(ARGV[12])
writeRecord(KEYS[1], record)
-- Bounded by the record it fences against: a marker outliving its record is
-- invariant I5, unusable and uncollectable at once.
redis.call("SET", KEYS[2], ARGV[4], "PX", tonumber(ARGV[13]))
redis.call("SADD", KEYS[3], ARGV[6])
return settledRevision
`;

/** Acquire a fresh lease with `SET NX PX`. Existing holders call `renew`. */
const CLAIM = `
-- render:claim
if redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[2]), "NX") then return ARGV[1] end
return nil
`;

const RENEW = `
-- render:renew
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

/** Save the projection after each Discord write and extend the paint lease. */
const CHECKPOINT = `
-- render:checkpoint
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[2], ARGV[2], "EX", tonumber(ARGV[3]))
redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[4]))
return 1
`;

/**
 * Keep the dispatch in the ready set if a newer intent arrives during paint.
 * Only a terminal frame at the latest revision can release the delivery.
 */
const COMPLETE = `
-- render:complete
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[2], ARGV[2], "EX", tonumber(ARGV[5]))
redis.call("DEL", KEYS[1])
local current = redis.call("GET", KEYS[3])
if current and tonumber(cjson.decode(current).revision) > tonumber(ARGV[3]) then return 2 end
redis.call("SREM", KEYS[4], ARGV[4])
if ARGV[6] == "1" then
  redis.call("EXPIRE", KEYS[5], tonumber(ARGV[5]))
  redis.call("SET", KEYS[6], "applied", "EX", tonumber(ARGV[5]))
end
return 1
`;

const RELEASE = `
-- render:release
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`;

/**
 * Stop retries after a permanent Discord failure. Keep the records until
 * expiry so late readers can still inspect the last attempt.
 */
const DISCARD = `
-- render:discard
redis.call("SREM", KEYS[1], ARGV[1])
for index = 2, 4 do
  if redis.call("EXISTS", KEYS[index]) == 1 then
    redis.call("EXPIRE", KEYS[index], tonumber(ARGV[2]))
  end
end
redis.call("SET", KEYS[5], "discarded", "EX", tonumber(ARGV[2]))
return 1
`;

/** Whether the paint finished, was overtaken, or lost its lease. */
export type PaintResult = "caught-up" | "newer" | "lost";

export interface PaintCompletion {
  readonly dispatchId: string;
  readonly claimToken: string;
  readonly projection: RenderProjection;
  readonly appliedRevision: number;
  readonly terminal: boolean;
}

/**
 * An accepted intent only needs a wakeup if the renderer needs another pass.
 * On a revision conflict, `behindRevision` gives the publisher the current
 * Redis revision so it can advance its counter and retry.
 */
export interface RenderPublication {
  readonly accepted: boolean;
  readonly shouldWake: boolean;
  readonly behindRevision?: number;
}

/** Publish render intents and track Discord writes under a single revision fence. */
export class RenderWriter {
  private readonly redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  /** Agent side: say what should be on screen. */
  async publish(intent: RenderIntent, controls?: RenderControls): Promise<RenderPublication> {
    // A question suspends the turn without parking it. Use the longer person
    // lease because the agent cannot refresh the turn while it waits for an answer.
    const waitingOnPerson =
      (intent.inputRequests?.length ?? 0) > 0 || (intent.authorizations?.length ?? 0) > 0;
    const outcome = Number(
      await this.redis.eval(
        PUBLISH,
        [
          renderIntentKey(intent.dispatchId),
          AGENT_RENDER_READY_SET_KEY,
          activeKey(intent.continuationKey),
          renderOutcomeKey(intent.dispatchId),
          taskControlKey(intent.dispatchId),
        ],
        [
          intent.revision,
          JSON.stringify(intent),
          renderMember(intent.dispatchId),
          RENDER_TTL_SECONDS,
          intent.phase,
          intent.dispatchId,
          intent.messageId,
          Date.now(),
          waitingOnPerson ? LeaseDuration.Person : LeaseDuration.Turn,
          Number(controls?.capability === "exact-turn-cancel-v1"),
        ],
      ),
    );
    if (outcome < 0) return { accepted: false, shouldWake: false, behindRevision: -outcome };
    return { accepted: outcome !== 0, shouldWake: outcome === 1 || outcome === 2 };
  }

  /**
   * Commit the final frame and hand the conversation to a person.
   * Return the settled revision if the delivery still owns the turn.
   */
  async settleAndPark(
    intent: RenderIntent,
    parked: ParkedPayload,
    controls?: RenderControls,
  ): Promise<number | undefined> {
    if (intent.phase === "streaming") return panic("cannot settle a streaming render intent");
    const outcome = Number(
      await this.redis.eval(
        SETTLE_AND_PARK,
        [
          activeKey(parked.continuationKey),
          parkedKey(parked.continuationKey),
          AGENT_READY_SET_KEY,
          renderIntentKey(intent.dispatchId),
          AGENT_RENDER_READY_SET_KEY,
          renderOutcomeKey(intent.dispatchId),
          taskControlKey(intent.dispatchId),
        ],
        [
          parked.dispatchId,
          parked.messageId,
          parked.sessionId,
          JSON.stringify(parked),
          parked.eveTurnId,
          queueMember(parked.continuationKey),
          intent.revision,
          JSON.stringify(intent),
          renderMember(intent.dispatchId),
          RENDER_TTL_SECONDS,
          Date.now(),
          LeaseDuration.Person,
          RECORD_TTL_MS,
          Number(controls?.capability === "exact-turn-cancel-v1"),
        ],
      ),
    );
    if (outcome === -2) {
      return panic("terminal render revision was reused with different content");
    }
    return z.int().positive().safeParse(outcome).data;
  }

  /** Bot side: take the paint lease if nobody holds it. */
  async claim(dispatchId: string): Promise<string | undefined> {
    const token = crypto.randomUUID();
    const raw = await this.redis.eval(
      CLAIM,
      [renderClaimKey(dispatchId)],
      [token, LeaseDuration.Paint],
    );
    return z.literal(token).safeParse(raw).data;
  }

  /** Still holding it? The renderer asks before every Discord write. */
  async renew(dispatchId: string, claimToken: string): Promise<boolean> {
    return evalFlag(
      this.redis,
      RENEW,
      [renderClaimKey(dispatchId)],
      [claimToken, LeaseDuration.Paint],
    );
  }

  /** Record what is now on screen, keeping the lease. */
  async checkpoint(
    dispatchId: string,
    claimToken: string,
    projection: RenderProjection,
    appliedRevision: number,
  ): Promise<boolean> {
    return evalFlag(
      this.redis,
      CHECKPOINT,
      [renderClaimKey(dispatchId), renderProjectionKey(dispatchId)],
      [
        claimToken,
        encodeProjection(projection, appliedRevision),
        RENDER_TTL_SECONDS,
        LeaseDuration.Paint,
      ],
    );
  }

  /** Give the lease back, recording where the paint got to. */
  async complete(completion: PaintCompletion): Promise<PaintResult> {
    const { dispatchId, claimToken, projection, appliedRevision, terminal } = completion;
    const outcome = Number(
      await this.redis.eval(
        COMPLETE,
        [
          renderClaimKey(dispatchId),
          renderProjectionKey(dispatchId),
          renderIntentKey(dispatchId),
          AGENT_RENDER_READY_SET_KEY,
          renderTargetKey(dispatchId),
          renderOutcomeKey(dispatchId),
        ],
        [
          claimToken,
          encodeProjection(projection, appliedRevision),
          appliedRevision,
          renderMember(dispatchId),
          RENDER_TTL_SECONDS,
          Number(terminal),
        ],
      ),
    );
    if (outcome === 1) return "caught-up";
    return outcome === 2 ? "newer" : "lost";
  }

  /** Drop the lease without finishing, so the sweep can pick it up again. */
  async release(dispatchId: string, claimToken: string): Promise<boolean> {
    return evalFlag(this.redis, RELEASE, [renderClaimKey(dispatchId)], [claimToken]);
  }

  /** Stop the renderer from retrying this dispatch after a permanent failure. */
  async discard(dispatchId: string): Promise<void> {
    await this.redis.eval(
      DISCARD,
      [
        AGENT_RENDER_READY_SET_KEY,
        renderIntentKey(dispatchId),
        renderTargetKey(dispatchId),
        renderProjectionKey(dispatchId),
        renderOutcomeKey(dispatchId),
      ],
      [renderMember(dispatchId), RENDER_TTL_SECONDS],
    );
  }
}

/** Stamp the applied revision when the renderer writes the projection. */
function encodeProjection(projection: RenderProjection, appliedRevision: number): string {
  return encodeStored(renderProjectionSchema, { ...projection, appliedRevision });
}
