/** @fileoverview Exercise deployment affinity and queue transitions against a test Redis instance. */

import { afterAll, expect } from "bun:test";

import { panic, Result } from "better-result";

import { closeRedis } from "../redis/client.ts";
import type { MessagePayload } from "../wire.ts";
import { activeKey, dispatchExecutionKey, executionKey, parkedKey, resetKey } from "./keys.ts";
import type { ExecutionBinding } from "./records/execution.ts";
import { createConversationStore, type ConversationStore } from "./store.ts";
import { conversationFixture as fixture, redisTest } from "./test-redis.ts";

const key = "99999999999999991";
const message: MessagePayload = {
  kind: "mention",
  continuationKey: key,
  messageId: "99999999999999992",
  content: "Where is my running turn?",
  channel: { id: key, name: "test" },
  principal: {
    userId: "99999999999999993",
    username: "tester",
    nickname: "tester",
    memberRoles: [],
  },
};

function candidate(id: string): ExecutionBinding {
  return {
    version: 1,
    generation: crypto.randomUUID(),
    identity: { id, projectId: "project", runtime: "eve-1.30.0", sandbox: "vercel-sandbox-v1" },
    originHash: "a".repeat(64),
  };
}

async function claim(store: ConversationStore) {
  const result = await store.delivery.claim(key);
  if (Result.isError(result)) panic(result.error.message, result.error);
  if (!result.value) panic("Expected a queued delivery");
  return result.value.payload;
}

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

redisTest(
  "concurrent promotions choose one permanent owner across restart and rollback",
  async () => {
    await using f = fixture();
    const candidates = Array.from({ length: 20 }, (_, n) => candidate(`deployment-${n}`));
    const outcomes = await Promise.all(
      candidates.map((offer) => f.store.execution.bind(key, offer, true)),
    );
    const winner = await f.store.executions.read(key);
    if (Result.isError(winner)) panic(winner.error.message, winner.error);
    if (!winner.value) panic("Conflict resolution did not select an owner");
    expect(candidates).toContainEqual(winner.value);
    for (const result of outcomes) expect(result).toEqual(Result.ok(winner.value));
    expect(await f.redis.pttl(executionKey(key))).toBe(-1);
    const restarted = createConversationStore({ redis: f.redis });
    await restarted.delivery.enqueue(message);
    expect(await restarted.execution.bind(key, candidate("rollback"), true)).toEqual(
      Result.ok(winner.value),
    );
    expect(await restarted.executions.read(key)).toEqual(winner);
  },
);

redisTest("legacy work blocks a new owner during queueing, claim and reset diversion", async () => {
  await using f = fixture();
  const { delivery, deliveries, execution, executions } = f.store;
  const fresh = candidate("new");
  await delivery.enqueue(message);
  expect(Result.isError(await execution.bind(key, fresh, true))).toBe(true);
  await claim(f.store);
  expect(Result.isError(await execution.bind(key, fresh, true))).toBe(true);
  const reset = await delivery.beginReset(key);
  expect(await delivery.commitReset(key, reset)).toBe(true);
  const nextReset = await delivery.beginReset(key);
  const next = { ...message, messageId: "99999999999999994" };
  await delivery.enqueue(next);
  expect(await deliveries.queueDepth(key)).toBe(0);
  expect(await deliveries.queueDepth(key, true)).toBe(1);
  expect(Result.isError(await execution.bind(key, fresh, true))).toBe(true);
  expect(await executions.read(key)).toEqual(Result.ok(undefined));
  const legacy = candidate("legacy");
  expect(await execution.bind(key, legacy)).toEqual(Result.ok(legacy));
  expect(await delivery.commitReset(key, nextReset)).toBe(false);
  expect(await execution.retireSession(key, nextReset, legacy.generation)).toBe(true);
  expect(await delivery.commitReset(key, nextReset)).toBe(true);
  const restored = await claim(f.store);
  expect(restored.messageId).toBe(next.messageId);
  expect(await execution.pinDispatch(key, restored.dispatchId)).toEqual(
    Result.ok({ ...legacy, generation: nextReset }),
  );
});

redisTest(
  "a parked marker still blocks promotion after its active record has disappeared",
  async () => {
    await using f = fixture();
    await f.redis.set(parkedKey(key), { sessionId: "parked" });
    expect(Result.isError(await f.store.execution.bind(key, candidate("new"), true))).toBe(true);
    expect(await f.store.executions.read(key)).toEqual(Result.ok(undefined));
  },
);

redisTest("a missing pin or stale generation cannot confirm a session", async () => {
  await using f = fixture();
  const { execution, executions } = f.store;
  const binding = candidate("first");
  const dispatch = crypto.randomUUID();
  expect(Result.isError(await execution.pinDispatch(key, dispatch))).toBe(true);
  await execution.bind(key, binding);
  expect(await execution.confirmSession(key, dispatch, binding.generation, "one")).toBe(false);
  expect(await execution.pinDispatch(key, dispatch)).toEqual(Result.ok(binding));
  expect(
    await execution.confirmSession(key, dispatch, binding.generation, "one", message.messageId),
  ).toBe(false);
  expect(await execution.confirmSession(key, dispatch, crypto.randomUUID(), "one")).toBe(false);
  expect(await executions.read(key)).toEqual(Result.ok(binding));
  const ttl = await f.redis.pttl(dispatchExecutionKey(dispatch));
  const day = 86_400_000;
  expect(ttl).toBeGreaterThan(32 * day - 60_000);
  expect(ttl).toBeLessThanOrEqual(32 * day);
  const confirm = (session: string) =>
    execution.confirmSession(key, dispatch, binding.generation, session);
  const attempts = await Promise.all([confirm("one"), confirm("two")]);
  expect(attempts.filter(Boolean)).toHaveLength(1);
  const active = { ...binding, sessionId: attempts[0] ? "one" : "two" };
  expect(await executions.read(key)).toEqual(Result.ok(active));
  expect(await executions.dispatch(dispatch)).toEqual(Result.ok(active));
  expect(await f.redis.pttl(dispatchExecutionKey(dispatch))).toBeGreaterThan(30 * day);
});

redisTest("a delayed dispatch learns the session confirmed by another dispatch", async () => {
  await using f = fixture();
  const { execution, executions } = f.store;
  const binding = candidate("first");
  const earlier = crypto.randomUUID();
  const later = crypto.randomUUID();
  await execution.bind(key, binding);
  await execution.pinDispatch(key, earlier);
  await execution.pinDispatch(key, later);
  expect(await execution.confirmSession(key, later, binding.generation, "confirmed")).toBe(true);
  expect(await executions.dispatch(earlier)).toEqual(Result.ok(binding));
  const refreshed = Result.ok({ ...binding, sessionId: "confirmed" });
  expect(await execution.pinDispatch(key, earlier)).toEqual(refreshed);
  expect(await executions.dispatch(earlier)).toEqual(refreshed);
  expect(await f.redis.pttl(dispatchExecutionKey(earlier))).toBeGreaterThan(0);
});

redisTest(
  "confirmation updates the active delivery and both bindings only for the admitted message",
  async () => {
    await using f = fixture();
    const { execution, executions, delivery, deliveries } = f.store;
    const binding = candidate("promoted");
    await execution.bind(key, binding);
    await delivery.enqueue(message);
    const { dispatchId, messageId } = await claim(f.store);
    await execution.pinDispatch(key, dispatchId);
    const confirm = (id: string) =>
      execution.confirmSession(key, dispatchId, binding.generation, "live", id);
    expect(await confirm(messageId)).toBe(false);
    const admitted = await delivery.markLive(key, dispatchId, messageId);
    if (admitted.status !== "start") panic("Expected a live delivery");
    expect(await confirm("another")).toBe(false);
    expect(await executions.read(key)).toEqual(Result.ok(binding));
    expect(await executions.dispatch(dispatchId)).toEqual(Result.ok(binding));
    expect((await deliveries.read(key))?.sessionId).toBe("");
    expect(await confirm(messageId)).toBe(true);
    expect(await confirm(messageId)).toBe(true);
    const confirmed = Result.ok({ ...binding, sessionId: "live" });
    expect(await executions.read(key)).toEqual(confirmed);
    expect(await executions.dispatch(dispatchId)).toEqual(confirmed);
    expect((await deliveries.read(key))?.sessionId).toBe("live");
    expect(await f.redis.pttl(activeKey(key))).toBeGreaterThan(0);
    const reset = await delivery.beginReset(key);
    expect(await f.store.resetCutoverStatus(key, reset)).toBe("busy");
    expect(await execution.retireSession(key, reset, binding.generation)).toBe(false);
    expect(await executions.read(key)).toEqual(confirmed);
    expect(await delivery.releaseIngress(key, admitted.attempt)).toBe(true);
    expect(await f.store.resetCutoverStatus(key, reset)).toBe("ready");
    expect(await execution.retireSession(key, reset, binding.generation)).toBe(true);
  },
);

redisTest("a dispatch cannot move away from its original Discord channel", async () => {
  await using f = fixture();
  const { delivery, execution, executions } = f.store;
  const other = "99999999999999995";
  await execution.bind(key, candidate("original"));
  await execution.bind(other, candidate("unrelated"));
  await delivery.enqueue(message);
  const { dispatchId } = await claim(f.store);
  expect(Result.isError(await execution.pinDispatch(other, dispatchId))).toBe(true);
  expect(await executions.dispatch(dispatchId)).toEqual(Result.ok(undefined));
  expect(Result.isOk(await execution.pinDispatch(key, dispatchId))).toBe(true);
});

redisTest("a crash after retirement recovers only messages from the reset window", async () => {
  await using f = fixture();
  const { delivery, execution, deliveries } = f.store;
  const binding = candidate("retained");
  await execution.bind(key, binding);
  await delivery.enqueue(message);
  const reset = await delivery.beginReset(key);
  const next = { ...message, messageId: "99999999999999994" };
  await delivery.enqueue(next);
  expect(await deliveries.queueDepth(key, true)).toBe(2);
  expect(await execution.retireSession(key, reset, binding.generation)).toBe(true);
  expect(await deliveries.queueDepth(key)).toBe(0);
  expect(await deliveries.queueDepth(key, true)).toBe(1);
  // Simulate expiry before a restarted worker can commit the reset.
  await f.redis.del(resetKey(key));
  const restarted = createConversationStore({ redis: f.redis });
  const restored = await claim(restarted);
  expect(restored.messageId).toBe(next.messageId);
  expect(await restarted.execution.pinDispatch(key, restored.dispatchId)).toEqual(
    Result.ok({ ...binding, generation: reset }),
  );
});

redisTest("changing a dispatch origin cannot redirect an existing turn", async () => {
  await using f = fixture();
  const { execution, executions } = f.store;
  const binding = candidate("first");
  const dispatch = crypto.randomUUID();
  const changed = { ...binding, originHash: "b".repeat(64) };
  await execution.bind(key, binding);
  await f.redis.set(dispatchExecutionKey(dispatch), changed);
  expect(Result.isError(await execution.pinDispatch(key, dispatch))).toBe(true);
  expect(await execution.confirmSession(key, dispatch, binding.generation, "one")).toBe(false);
  expect(await executions.read(key)).toEqual(Result.ok(binding));
  expect(await executions.dispatch(dispatch)).toEqual(Result.ok(changed));
});

redisTest(
  "reset keeps the deployment and preserves the old pin for delayed artifacts",
  async () => {
    await using f = fixture();
    const { execution, executions, delivery } = f.store;
    const binding = candidate("first");
    const dispatch = crypto.randomUUID();
    await execution.bind(key, binding);
    await execution.pinDispatch(key, dispatch);
    expect(await execution.confirmSession(key, dispatch, binding.generation, "old")).toBe(true);
    const reset = await delivery.beginReset(key);
    expect(await execution.retireSession(key, crypto.randomUUID(), binding.generation)).toBe(false);
    expect(await execution.retireSession(key, reset, crypto.randomUUID())).toBe(false);
    expect(await execution.retireSession(key, reset, binding.generation)).toBe(true);
    expect(await execution.retireSession(key, reset, binding.generation)).toBe(true);
    expect(await delivery.commitReset(key, reset)).toBe(true);
    expect(await execution.confirmSession(key, dispatch, binding.generation, "late")).toBe(false);
    expect(Result.isError(await execution.pinDispatch(key, dispatch))).toBe(true);
    expect(await executions.dispatch(dispatch)).toEqual(
      Result.ok({ ...binding, sessionId: "old" }),
    );
    const current = Result.ok({ ...binding, generation: reset });
    expect(await executions.read(key)).toEqual(current);
    const delayed = crypto.randomUUID();
    expect(Result.isError(await execution.pinDispatch(key, delayed, binding.generation))).toBe(
      true,
    );
    expect(await executions.dispatch(delayed)).toEqual(Result.ok(undefined));
    expect(await execution.pinDispatch(key, delayed, reset)).toEqual(current);
  },
);

redisTest("malformed ownership and active records fail closed", async () => {
  await using f = fixture();
  const { execution, executions, delivery, deliveries } = f.store;
  const binding = candidate("retained");
  await execution.bind(key, binding);
  const reset = await delivery.beginReset(key);
  await f.redis.set(activeKey(key), "broken");
  expect(Result.isError(await deliveries.readStrict(key))).toBe(true);
  expect(await f.store.resetCutoverStatus(key, reset)).toBe("busy");
  expect(await execution.retireSession(key, reset, binding.generation)).toBe(false);
  expect(await executions.read(key)).toEqual(Result.ok(binding));
  await f.redis.set(executionKey(key), "broken");
  expect(Result.isError(await executions.read(key))).toBe(true);
  expect(Result.isError(await execution.bind(key, candidate("replacement")))).toBe(true);
  expect(await f.redis.get(executionKey(key))).toBe("broken");
});

redisTest("stored JSON null cannot pass for an unused continuation", async () => {
  await using f = fixture();
  const { execution, executions, deliveries } = f.store;
  const dispatch = crypto.randomUUID();
  expect(await executions.read(key)).toEqual(Result.ok(undefined));
  expect(await executions.dispatch(dispatch)).toEqual(Result.ok(undefined));
  expect(await deliveries.readStrict(key)).toEqual(Result.ok(undefined));
  await f.redis.set(executionKey(key), "null");
  await f.redis.set(dispatchExecutionKey(dispatch), "null");
  await f.redis.set(activeKey(key), "null");
  expect(Result.isError(await executions.read(key))).toBe(true);
  expect(Result.isError(await executions.dispatch(dispatch))).toBe(true);
  expect(Result.isError(await deliveries.readStrict(key))).toBe(true);
  expect(Result.isError(await execution.bind(key, candidate("new")))).toBe(true);
});
