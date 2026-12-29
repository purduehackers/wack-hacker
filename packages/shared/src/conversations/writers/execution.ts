/** @fileoverview Bind continuations to immutable deployments and fence every dispatch by its generation. */

import { z } from "zod";

import { InvalidInput } from "../../errors.ts";
import type { RedisClient } from "../../redis/client.ts";
import { Result } from "../../result/index.ts";
import { decodeStored, evalFlag } from "../io.ts";
import {
  activeKey,
  AGENT_READY_SET_KEY,
  dispatchExecutionKey,
  executionKey,
  parkedKey,
  pendingKey,
  QUEUE_INDEX_KEY,
  queueMember,
  renderTargetKey,
  resetKey,
  resetPendingKey,
} from "../keys.ts";
import { RECORD_TTL_MS } from "../lease.ts";
import {
  EXECUTION_BINDING_LUA,
  executionBindingSchema,
  type ExecutionBinding,
} from "../records/execution.ts";

// A dispatch can produce a private artifact at the end of its delivery lifetime.
// The download route must still reach its owner through the artifact's 30-day retention.
const DISPATCH_TTL_SECONDS = RECORD_TTL_MS / 1_000 + 30 * 24 * 60 * 60;

const BIND = `
-- execution:bind
local existing = redis.call("GET", KEYS[1])
if existing then return existing end
-- An older gateway may have accepted work while we probed the two deployments.
if ARGV[2] == "1" and redis.call("EXISTS", KEYS[2], KEYS[3], KEYS[4], KEYS[5]) ~= 0 then
  return nil
end
redis.call("SET", KEYS[1], ARGV[1])
return ARGV[1]
`;

const DISPATCH = `
-- execution:dispatch
${EXECUTION_BINDING_LUA}
local raw = redis.call("GET", KEYS[1])
local owner = readBinding(raw)
if not owner or (ARGV[4] ~= "" and owner.generation ~= ARGV[4]) then return nil end
local targetRaw = redis.call("GET", KEYS[3])
if targetRaw then
  local target = readRecord(targetRaw)
  if not target or target.continuationKey ~= ARGV[2] or target.dispatchId ~= ARGV[3] then return nil end
end
local existing = redis.call("GET", KEYS[2])
if existing then
  local pinned = readBinding(existing)
  if not matches(owner, pinned) then return nil end
  if pinned.sessionId == owner.sessionId then return existing end
  redis.call("SET", KEYS[2], raw, "KEEPTTL")
else
  redis.call("SET", KEYS[2], raw, "EX", tonumber(ARGV[1]))
end
return raw
`;

const CONFIRM = `
-- execution:confirm
${EXECUTION_BINDING_LUA}
local owner = readBinding(redis.call("GET", KEYS[1]))
local pinned = readBinding(redis.call("GET", KEYS[2]))
if not matches(owner, pinned) or owner.generation ~= ARGV[1] then return 0 end
if owner.sessionId and owner.sessionId ~= ARGV[2] then return 0 end
-- Ingress owns the delivery. A bot replay may arrive after that record has gone.
local delivery
if ARGV[4] ~= "" then
  delivery = readRecord(redis.call("GET", KEYS[3]))
  if not delivery or delivery.dispatchId ~= ARGV[3] or delivery.messageId ~= ARGV[4] then return 0 end
  if delivery.phase ~= "live" and delivery.phase ~= "parked" then return 0 end
  if delivery.sessionId ~= "" and delivery.sessionId ~= ARGV[2] then return 0 end
  delivery.sessionId = ARGV[2]
end
owner.sessionId = ARGV[2]
local confirmed = cjson.encode(owner)
if delivery then redis.call("SET", KEYS[3], cjson.encode(delivery), "KEEPTTL") end
redis.call("SET", KEYS[2], confirmed, "KEEPTTL")
redis.call("SET", KEYS[1], confirmed)
return 1
`;

const RETIRE = `
-- execution:retire
${EXECUTION_BINDING_LUA}
if redis.call("GET", KEYS[2]) ~= ARGV[1] then return 0 end
local owner = readBinding(redis.call("GET", KEYS[1]))
if not owner then return 0 end
if owner.generation == ARGV[1] then return 1 end
if owner.generation ~= ARGV[2] then return 0 end
local active = redis.call("GET", KEYS[3])
if active then
  local delivery = readRecord(active)
  if not delivery or not delivery.dispatchId or not delivery.phase then return 0 end
  local ingress = delivery.ingress
  if ingress ~= nil then
    if type(ingress) ~= "table" or type(ingress.expiresAtMs) ~= "number" then return 0 end
    if ingress.expiresAtMs > tonumber(ARGV[4]) then return 0 end
  end
end
owner.generation = ARGV[1]
owner.sessionId = nil
redis.call("SET", KEYS[1], cjson.encode(owner))
-- A crash before commitReset must not let old pending messages enter the new generation.
-- New messages stay in the shadow queue until the barrier clears or expires.
redis.call("DEL", KEYS[3], KEYS[4], KEYS[5])
redis.call("SREM", KEYS[6], ARGV[3])
if redis.call("EXISTS", KEYS[8]) == 0 then redis.call("SREM", KEYS[7], ARGV[3]) end
return 1
`;

function requiredBinding(subject: string, raw: unknown) {
  const value = decodeStored(executionBindingSchema, subject, raw);
  if (Result.isError(value)) return value;
  if (value.value === undefined)
    return Result.err(
      new InvalidInput({ subject, issues: ["Execution ownership changed or is unavailable"] }),
    );
  return Result.ok(value.value);
}

/** Only the first verified deployment can acquire an unbound continuation. */
export class ExecutionWriter {
  private readonly redis: Pick<RedisClient, "eval">;

  constructor(redis: Pick<RedisClient, "eval">) {
    this.redis = redis;
  }

  /** A current deployment can only acquire idle addresses. Existing bindings never expire. */
  async bind(continuationKey: string, binding: ExecutionBinding, requireIdle = false) {
    const validated = requiredBinding("candidate deployment", binding);
    if (Result.isError(validated)) return validated;
    return requiredBinding(
      "conversation execution binding",
      await this.redis.eval(
        BIND,
        [
          executionKey(continuationKey),
          activeKey(continuationKey),
          pendingKey(continuationKey),
          resetPendingKey(continuationKey),
          parkedKey(continuationKey),
        ],
        [JSON.stringify(validated.value), Number(requireIdle)],
      ),
    );
  }

  /** Keep the original owner across retries and fill in the session after first admission. */
  async pinDispatch(continuationKey: string, dispatchId: string, expectedGeneration?: string) {
    return requiredBinding(
      "dispatch execution binding",
      await this.redis.eval(
        DISPATCH,
        [
          executionKey(continuationKey),
          dispatchExecutionKey(dispatchId),
          renderTargetKey(dispatchId),
        ],
        [DISPATCH_TTL_SECONDS, continuationKey, dispatchId, expectedGeneration ?? ""],
      ),
    );
  }

  /** Pass the message ID at ingress to confirm both the delivery and the binding atomically. */
  async confirmSession(
    continuationKey: string,
    dispatchId: string,
    generation: string,
    sessionId: string,
    messageId?: string,
  ): Promise<boolean> {
    if (
      !executionBindingSchema.shape.sessionId.unwrap().safeParse(sessionId).success ||
      messageId === ""
    )
      return false;
    return evalFlag(
      this.redis,
      CONFIRM,
      [executionKey(continuationKey), dispatchExecutionKey(dispatchId), activeKey(continuationKey)],
      [generation, sessionId, dispatchId, messageId ?? ""],
    );
  }

  /** A successful reset clears the old session but keeps its deployment and historical dispatches. */
  async retireSession(continuationKey: string, resetId: string, generation: string) {
    if (!z.uuid().safeParse(resetId).success) return false;
    return evalFlag(
      this.redis,
      RETIRE,
      [
        executionKey(continuationKey),
        resetKey(continuationKey),
        activeKey(continuationKey),
        pendingKey(continuationKey),
        parkedKey(continuationKey),
        AGENT_READY_SET_KEY,
        QUEUE_INDEX_KEY,
        resetPendingKey(continuationKey),
      ],
      [resetId, generation, queueMember(continuationKey), Date.now()],
    );
  }
}
