/** @fileoverview The legacy app can confirm delivery. Only the gateway assigns or rotates a binding. */
import type { RedisClient } from "../../redis/client.ts";
import { evalFlag } from "../io.ts";
import { activeKey, dispatchExecutionKey, executionKey } from "../keys.ts";
import { executionBindingSchema } from "../records/execution.ts";

const READ_RECORD = `
local function readRecord(raw)
  if not raw then return nil end
  local ok, value = pcall(cjson.decode, raw)
  if ok and type(value) == "table" then return value end
end
local function readBinding(raw)
  local value = readRecord(raw)
  if not value or value.version ~= 1 or type(value.identity) ~= "table" then return nil end
  local owner = value.identity
  if not owner.id or not owner.projectId or not owner.runtime or not owner.sandbox
    or not value.originHash or not value.generation then return nil end
  return value
end
`;

const COMPARE_BINDINGS = `
${READ_RECORD}
local function matches(owner, pinned)
  return owner and pinned
    and owner.generation == pinned.generation and owner.originHash == pinned.originHash
    and owner.identity.id == pinned.identity.id and owner.identity.projectId == pinned.identity.projectId
    and owner.identity.runtime == pinned.identity.runtime and owner.identity.sandbox == pinned.identity.sandbox
    and (not pinned.sessionId or pinned.sessionId == owner.sessionId)
end
`;

const CONFIRM = `
-- execution:confirm
${COMPARE_BINDINGS}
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

export class ExecutionWriter {
  private readonly redis: Pick<RedisClient, "eval">;

  constructor(redis: Pick<RedisClient, "eval">) {
    this.redis = redis;
  }

  /** Pass the message ID at ingress to confirm both the delivery and the binding atomically. */
  async confirmSession(
    continuationKey: string,
    dispatchId: string,
    generation: string,
    sessionId: string,
    messageId: string,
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
      [generation, sessionId, dispatchId, messageId],
    );
  }
}
