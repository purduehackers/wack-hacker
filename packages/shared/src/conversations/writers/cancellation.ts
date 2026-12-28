/**
 * @fileoverview Store the first Stop click before contacting Eve.
 * The bot and agent both check the active turn and the deployment that owns it.
 * Only Eve's settlement changes the outcome or releases the turn.
 */
import { panic, Result } from "better-result";
import type { z } from "zod";

import type { RedisClient } from "../../redis/client.ts";
import { EXACT_TURN_RUNTIME, type CancelRequestPayload, type CancelResponse } from "../../wire.ts";
import { decodeStored } from "../io.ts";
import {
  activeKey,
  AGENT_CANCEL_READY_SET_KEY,
  AGENT_RENDER_READY_SET_KEY,
  dispatchExecutionKey,
  dispatchIdFromRenderMember,
  executionKey,
  renderIntentKey,
  renderMember,
  renderProjectionKey,
  renderTargetKey,
  resetKey,
  taskControlKey,
} from "../keys.ts";
import {
  cancellationStatusSchema,
  REVISION_LUA,
  taskControlSchema,
  type TaskControl,
} from "../records/cancellation.ts";
import { EXECUTION_BINDING_LUA } from "../records/execution.ts";
import { RENDER_TTL_SECONDS } from "../records/render.ts";

const MATCH_COMMAND = `
local function sameTarget(saved, payload)
  return saved.dispatchId == payload.dispatchId
    and saved.continuationKey == payload.continuationKey
    and saved.sessionId == payload.sessionId and saved.eveTurnId == payload.eveTurnId
    and saved.renderRevision == payload.renderRevision
    and saved.anchorMessageId == payload.anchorMessageId
    and saved.channelId == payload.channelId
    and saved.principal.userId == payload.principal.userId
end
`;

/** Repeat the same checks at admission and just before dispatch to close the reset race. */
const ADMIT = `
${REVISION_LUA}
${MATCH_COMMAND}
${EXECUTION_BINDING_LUA}
-- cancellation:admit
local payload = cjson.decode(ARGV[1])
local authorize = ARGV[2] == "authorize"
local raw = redis.call("GET", KEYS[1])
local intent = readRecord(raw)
local target = readRecord(redis.call("GET", KEYS[2]))
local control = readRecord(redis.call("GET", KEYS[3]))
if not intent or not target or not control then return "stale" end
if target.dispatchId ~= payload.dispatchId or target.continuationKey ~= payload.continuationKey
  or target.channelId ~= payload.channelId or target.requesterUserId ~= payload.principal.userId
  or intent.dispatchId ~= payload.dispatchId or intent.continuationKey ~= payload.continuationKey
  or intent.messageId ~= target.messageId or intent.sessionId ~= payload.sessionId
  or intent.eveTurnId ~= payload.eveTurnId
  or control.sessionId ~= payload.sessionId or control.eveTurnId ~= payload.eveTurnId
  or control.capability ~= "exact-turn-cancel-v1"
then return "stale" end

-- A replay can recover a settled receipt without reissuing the command.
local command = control.request
if command then
  if type(command) ~= "table" then return "stale" end
  local previous = readRecord(command.payload)
  if not previous or type(previous.principal) ~= "table" or not sameTarget(previous, payload)
    then return "stale" end
  if authorize and previous.interactionId ~= payload.interactionId then return "stale" end
  if command.status ~= "pending" then return command.status end
elseif authorize then
  return "stale"
end

if redis.call("EXISTS", KEYS[5]) == 1 then return "stale" end
local current = readBinding(redis.call("GET", KEYS[7]))
local pinned = readBinding(redis.call("GET", KEYS[8]))
if not matches(current, pinned)
  or current.sessionId ~= payload.sessionId or pinned.sessionId ~= payload.sessionId
then return "stale" end
if current.identity.runtime ~= ARGV[6] then return "unsupported" end

local activeRaw = redis.call("GET", KEYS[6])
if not activeRaw or control.outcome or intent.phase ~= "streaming" then
  if authorize then return "no-active-turn" end
  return "stale"
end
local active = readRecord(activeRaw)
if not active or active.phase ~= "live" or active.dispatchId ~= payload.dispatchId
  or active.messageId ~= target.messageId or active.sessionId ~= payload.sessionId
then return "stale" end
if active.ingress and tonumber(active.ingress.expiresAtMs) > tonumber(ARGV[3]) then
  return "busy"
end
if command then return "pending" end

-- A new click must match the card Discord actually displays. A pending command
-- retains its original coordinates even if a later paint updates the card.
local projection = readRecord(redis.call("GET", KEYS[4]))
if not projection or intent.revision ~= payload.renderRevision
  or projection.anchorMessageId ~= payload.anchorMessageId
  or projection.appliedRevision ~= payload.renderRevision
then return "stale" end
local bumped = atRevision(raw, intent.revision + 1)
control.request = { payload = ARGV[1], status = "pending" }
redis.call("SET", KEYS[3], cjson.encode(control), "EX", tonumber(ARGV[4]))
redis.call("SET", KEYS[1], bumped, "KEEPTTL")
redis.call("SADD", KEYS[9], ARGV[5])
redis.call("SADD", KEYS[10], ARGV[5])
return "pending"
`;

const ACKNOWLEDGE = `
${REVISION_LUA}
${MATCH_COMMAND}
-- cancellation:acknowledge
local raw = redis.call("GET", KEYS[1])
if not raw then redis.call("SREM", KEYS[3], ARGV[3]) return 0 end
local control = cjson.decode(raw)
local payload = cjson.decode(ARGV[1])
if control.sessionId ~= payload.sessionId or control.eveTurnId ~= payload.eveTurnId
  or not control.request then return 0 end
local saved = cjson.decode(control.request.payload)
if not sameTarget(saved, payload) or saved.interactionId ~= payload.interactionId then return 0 end
if control.request.status ~= "pending" then return 1 end
local nextIntent = nil
local intentRaw = redis.call("GET", KEYS[2])
if intentRaw then
  local intent = cjson.decode(intentRaw)
  if intent.phase == "streaming" and intent.sessionId == payload.sessionId
    and intent.eveTurnId == payload.eveTurnId and intent.dispatchId == payload.dispatchId
  then nextIntent = atRevision(intentRaw, intent.revision + 1) end
end
control.request.status = ARGV[2]
redis.call("SET", KEYS[1], cjson.encode(control), "KEEPTTL")
redis.call("SREM", KEYS[3], ARGV[3])
if nextIntent then
  redis.call("SET", KEYS[2], nextIntent, "KEEPTTL")
  redis.call("SADD", KEYS[4], ARGV[3])
end
return 1
`;

/** Another worker can replace a stale entry after the recovery scan reads it. */
const PRUNE = `
local raw = redis.call("GET", KEYS[1])
if raw then
  local request = cjson.decode(raw).request
  if request and request.status == "pending" then return 0 end
end
return redis.call("SREM", KEYS[2], ARGV[1])
`;

export type CancellationStatus = z.output<typeof cancellationStatusSchema>;

/** Each dispatch owns one receipt. Bot restarts can recover its exact payload. */
export class CancellationWriter {
  private readonly redis: Pick<RedisClient, "get" | "eval" | "smembers">;

  constructor(redis: Pick<RedisClient, "get" | "eval" | "smembers">) {
    this.redis = redis;
  }

  /** Missing metadata hides controls. Corruption must also reach the reporter. */
  async read(dispatchId: string): Promise<TaskControl | undefined> {
    const raw = await this.redis.get(taskControlKey(dispatchId));
    const decoded = decodeStored(taskControlSchema, "task control", raw);
    if (Result.isError(decoded)) return panic(decoded.error.message, decoded.error);
    const command = decoded.value?.request?.payload;
    if (
      command &&
      (command.dispatchId !== dispatchId ||
        command.sessionId !== decoded.value?.sessionId ||
        command.eveTurnId !== decoded.value?.eveTurnId)
    ) {
      return panic("Task control receipt belongs to a different dispatch or turn");
    }
    return decoded.value;
  }

  /** Reuse the render member encoding to identify dispatches across restarts. */
  async pending(): Promise<string[]> {
    return (await this.redis.smembers(AGENT_CANCEL_READY_SET_KEY)).flatMap((member) => {
      const dispatchId = dispatchIdFromRenderMember(member);
      return dispatchId === undefined ? [] : [dispatchId];
    });
  }

  /** Remove an expired receipt from the recovery index. */
  async forgetPending(dispatchId: string): Promise<void> {
    await this.redis.eval(
      PRUNE,
      [taskControlKey(dispatchId), AGENT_CANCEL_READY_SET_KEY],
      [renderMember(dispatchId)],
    );
  }

  /** Save the first requester click and repaint through the normal render queue. */
  async request(payload: CancelRequestPayload): Promise<CancellationStatus> {
    return this.admit(payload, "request");
  }

  /** Check the pending command and generation immediately before contacting Eve. */
  async authorize(payload: CancelRequestPayload): Promise<CancellationStatus> {
    return this.admit(payload, "authorize");
  }

  private async admit(payload: CancelRequestPayload, operation: "request" | "authorize") {
    const raw = await this.redis.eval(
      ADMIT,
      [
        renderIntentKey(payload.dispatchId),
        renderTargetKey(payload.dispatchId),
        taskControlKey(payload.dispatchId),
        renderProjectionKey(payload.dispatchId),
        resetKey(payload.continuationKey),
        activeKey(payload.continuationKey),
        executionKey(payload.continuationKey),
        dispatchExecutionKey(payload.dispatchId),
        AGENT_CANCEL_READY_SET_KEY,
        AGENT_RENDER_READY_SET_KEY,
      ],
      [
        JSON.stringify(payload),
        operation,
        Date.now(),
        RENDER_TTL_SECONDS,
        renderMember(payload.dispatchId),
        EXACT_TURN_RUNTIME,
      ],
    );
    return cancellationStatusSchema.safeParse(raw).data ?? "stale";
  }

  /** A matching receipt closes retries. It cannot advance the delivery or change a terminal frame. */
  async acknowledge(
    payload: CancelRequestPayload,
    status: Exclude<CancelResponse["status"], "busy">,
  ): Promise<void> {
    await this.redis.eval(
      ACKNOWLEDGE,
      [
        taskControlKey(payload.dispatchId),
        renderIntentKey(payload.dispatchId),
        AGENT_CANCEL_READY_SET_KEY,
        AGENT_RENDER_READY_SET_KEY,
      ],
      [JSON.stringify(payload), status, renderMember(payload.dispatchId)],
    );
  }
}
