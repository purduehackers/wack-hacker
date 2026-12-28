/** @fileoverview Race Stop requests against Redis delivery, approval and rendering transitions. */
import { afterAll, expect } from "bun:test";

import { panic, Result } from "better-result";

import { closeRedis } from "../redis/client.ts";
import type { RenderIntent } from "../wire.ts";
import {
  activeKey,
  dispatchExecutionKey,
  executionKey,
  renderProjectionKey,
  taskControlKey,
} from "./keys.ts";
import { RENDER_TTL_SECONDS } from "./records/render.ts";
import { createConversationStore } from "./store.ts";
import { prepareCancellation as prepare } from "./test-cancellation.ts";
import { conversationFixture, redisTest } from "./test-redis.ts";

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

redisTest(
  "competing submissions preserve one request across restart and acknowledge it exactly once",
  async () => {
    await using fixture = conversationFixture();
    const { redis, store, payload, intent, dispatchId, continuationKey } = await prepare(fixture);
    const submissions = [payload, { ...payload, interactionId: "99999999999999705" }];
    expect(
      await Promise.all(submissions.map((click) => store.cancellations.request(click))),
    ).toEqual(["pending", "pending"]);
    const restarted = createConversationStore({ redis });
    const control = await restarted.cancellations.read(dispatchId);
    const first = control?.request?.payload;
    if (!first) return panic("Missing durable request");
    expect(submissions).toContainEqual(first);
    expect(first.principal.memberRoles).toEqual([]);
    expect(await restarted.cancellations.pending()).toEqual([dispatchId]);
    const ttl = await redis.pttl(taskControlKey(dispatchId));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(RENDER_TTL_SECONDS * 1000);
    expect(await restarted.renders.intent(dispatchId)).toEqual(
      Result.ok({ ...intent, revision: 2 }),
    );
    for (const click of submissions) {
      expect(await restarted.cancellations.authorize(click)).toBe(
        click.interactionId === first.interactionId ? "pending" : "stale",
      );
    }
    await restarted.cancellations.acknowledge(
      { ...first, principal: { ...first.principal, userId: "99999999999999796" } },
      "accepted",
    );
    await restarted.cancellations.forgetPending(dispatchId);
    expect(await restarted.cancellations.pending()).toEqual([dispatchId]);
    expect(await restarted.cancellations.authorize(first)).toBe("pending");
    await restarted.cancellations.acknowledge(first, "accepted");
    await restarted.cancellations.acknowledge(first, "accepted");
    expect(await restarted.cancellations.authorize(first)).toBe("accepted");
    expect(await restarted.cancellations.pending()).toEqual([]);
    expect(await restarted.renders.intent(dispatchId)).toEqual(
      Result.ok({ ...intent, revision: 3 }),
    );
    expect((await restarted.cancellations.read(dispatchId))?.outcome).toBeUndefined();
    expect((await restarted.deliveries.read(continuationKey))?.phase).toBe("live");
    expect(await restarted.renders.outcome(dispatchId)).toBeUndefined();
  },
);

redisTest("stale or unrelated controls cannot request cancellation", async () => {
  await using fixture = conversationFixture();
  const { redis, store, payload, dispatchId, intent } = await prepare(fixture);
  for (const change of [
    { dispatchId: crypto.randomUUID() },
    { continuationKey: "99999999999999797" },
    { renderRevision: 2 },
    { anchorMessageId: "99999999999999799" },
    { sessionId: "another-session" },
    { eveTurnId: "another-turn" },
    { channelId: "99999999999999798" },
    { principal: { ...payload.principal, userId: "99999999999999796" } },
  ]) {
    expect(await store.cancellations.request({ ...payload, ...change })).toBe("stale");
  }
  const updated = { ...intent, revision: 2 };
  expect(
    (await store.render.publish(updated, { capability: "exact-turn-cancel-v1" })).accepted,
  ).toBe(true);
  expect(await store.cancellations.request(payload)).toBe("stale");
  expect(await store.cancellations.request({ ...payload, renderRevision: 2 })).toBe("stale");
  await redis.del(renderProjectionKey(dispatchId));
  expect(await store.cancellations.request({ ...payload, renderRevision: 2 })).toBe("stale");
  expect(await store.cancellations.pending()).toEqual([]);
  expect((await store.cancellations.read(dispatchId))?.request).toBeUndefined();
});

redisTest(
  "Stop requires both execution owners and the same generation at admission and delivery",
  async () => {
    await using fixture = conversationFixture();
    const { redis, store, binding, payload, dispatchId, continuationKey } = await prepare(fixture);
    const pinned = dispatchExecutionKey(dispatchId);
    const owner = executionKey(continuationKey);
    const replacement = { ...binding, generation: crypto.randomUUID() };
    await redis.del(pinned);
    expect(await store.cancellations.request(payload)).toBe("stale");
    await redis.del(owner);
    expect(await store.cancellations.request(payload)).toBe("stale");
    await redis.set(pinned, binding);
    expect(await store.cancellations.request(payload)).toBe("stale");
    await redis.set(owner, replacement);
    expect(await store.cancellations.request(payload)).toBe("stale");
    await redis.set(owner, "{broken");
    expect(await store.cancellations.request(payload)).toBe("stale");
    await redis.set(owner, binding);
    expect(await store.cancellations.request(payload)).toBe("pending");
    await redis.set(owner, replacement);
    expect(await store.cancellations.authorize(payload)).toBe("stale");
    await redis.set(owner, binding);
    await redis.set(pinned, { ...binding, identity: "unknown" });
    expect(await store.cancellations.authorize(payload)).toBe("stale");
    await redis.del(pinned);
    expect(await store.cancellations.authorize(payload)).toBe("stale");
  },
);

redisTest("matching legacy deployments cannot cancel a specific turn", async () => {
  await using fixture = conversationFixture();
  const { redis, store, binding, payload, dispatchId, continuationKey } = await prepare(fixture);
  async function setRuntime(runtime: string) {
    const record = { ...binding, identity: { ...binding.identity, runtime } };
    await redis.set(executionKey(continuationKey), record);
    await redis.set(dispatchExecutionKey(dispatchId), record);
  }
  await setRuntime("eve-0.31.3");
  expect(await store.cancellations.request(payload)).toBe("unsupported");
  expect(await store.cancellations.pending()).toEqual([]);
  await setRuntime(binding.identity.runtime);
  expect(await store.cancellations.request(payload)).toBe("pending");
  await setRuntime("eve-0.31.3");
  expect(await store.cancellations.authorize(payload)).toBe("unsupported");
});

redisTest("an ordinary render cannot enable Stop without an explicit capability", async () => {
  await using fixture = conversationFixture();
  const { redis, store, intent, dispatchId, paint, payload } = await prepare(fixture);
  await redis.del(taskControlKey(dispatchId));
  expect((await store.render.publish({ ...intent, revision: 2 })).accepted).toBe(true);
  expect(await paint(2, false)).toBe("caught-up");
  expect(await store.cancellations.read(dispatchId)).toBeUndefined();
  expect(await store.cancellations.request({ ...payload, renderRevision: 2 })).toBe("stale");
  expect(await store.cancellations.pending()).toEqual([]);
});

redisTest(
  "a claimed approval temporarily holds ingress and a reset makes a pending command stale",
  async () => {
    await using fixture = conversationFixture();
    const { store, payload, continuationKey, dispatchId } = await prepare(fixture);
    const interactionId = "99999999999999706";
    const response = await store.interaction.claim({
      continuationKey,
      dispatchId,
      interactionId,
      renderRevision: 1,
      authChannelId: continuationKey,
      requestId: "approval",
      optionId: "yes",
      principal: payload.principal,
    });
    expect(response.claim).toBe("claimed");
    expect(await store.cancellations.request(payload)).toBe("busy");
    expect(await store.delivery.releaseIngress(continuationKey, interactionId)).toBe(true);
    expect(await store.cancellations.request(payload)).toBe("pending");
    await store.delivery.beginReset(continuationKey);
    expect(await store.cancellations.authorize(payload)).toBe("stale");
  },
);

redisTest("a delayed command cannot stop a different dispatch on the same channel", async () => {
  await using fixture = conversationFixture();
  const { redis, store, payload, continuationKey } = await prepare(fixture);
  expect(await store.cancellations.request(payload)).toBe("pending");
  const active = await store.deliveries.read(continuationKey);
  if (!active) return panic("Expected a delivery to replace");
  await redis.set(
    activeKey(continuationKey),
    { ...active, dispatchId: crypto.randomUUID() },
    { keepTtl: true },
  );
  expect(await store.cancellations.authorize(payload)).toBe("stale");
});

redisTest(
  "a completed turn wins the race against a late cancellation or acknowledgement",
  async () => {
    await using fixture = conversationFixture();
    const { store, payload, intent, parked, dispatchId } = await prepare(fixture);
    expect(await store.cancellations.request(payload)).toBe("pending");
    const final: RenderIntent = { ...intent, phase: "completed", revision: 4, inputRequests: [] };
    await store.render.settleAndPark(final, parked, { capability: "exact-turn-cancel-v1" });
    expect(await store.cancellations.authorize(payload)).toBe("no-active-turn");
    await store.cancellations.acknowledge(payload, "no-active-turn");
    expect(await store.renders.intent(dispatchId)).toEqual(Result.ok(final));
    expect((await store.cancellations.read(dispatchId))?.outcome).toBeUndefined();
  },
);

redisTest(
  "confirmed cancellation preserves partial output and releases the delivery only after paint",
  async () => {
    await using fixture = conversationFixture();
    const { store, payload, intent, parked, dispatchId, continuationKey, paint } =
      await prepare(fixture);
    await store.cancellations.request(payload);
    const final: RenderIntent = {
      ...intent,
      phase: "cancelled",
      revision: 2,
      inputRequests: [],
      text: intent.text.padEnd(12_000, ' {"revision": 42}'),
    };
    expect(
      await store.render.settleAndPark(final, parked, { capability: "exact-turn-cancel-v1" }),
    ).toBe(3);
    expect(await store.renders.intent(dispatchId)).toEqual(Result.ok({ ...final, revision: 3 }));
    expect((await store.cancellations.read(dispatchId))?.outcome).toBe("cancelled");
    expect(await store.delivery.complete(parked)).toBe("pending");
    expect(await paint(3, true)).toBe("caught-up");
    expect(await store.delivery.complete(parked)).toBe("completed");
    expect(await store.deliveries.read(continuationKey)).toBeUndefined();
  },
);

redisTest("lost control metadata cannot block terminal publication or orphan cleanup", async () => {
  await using fixture = conversationFixture();
  const { redis, store, payload, intent, parked, dispatchId } = await prepare(fixture);
  await store.cancellations.request(payload);
  await redis.set(taskControlKey(dispatchId), "{broken", { keepTtl: true });
  const control = await Result.tryPromise(() => store.cancellations.read(dispatchId));
  expect(Result.isError(control)).toBe(true);
  const final: RenderIntent = { ...intent, phase: "completed", revision: 4, inputRequests: [] };
  await store.render.settleAndPark(final, parked, { capability: "exact-turn-cancel-v1" });
  expect(await store.renders.intent(dispatchId)).toEqual(Result.ok(final));
  await redis.del(taskControlKey(dispatchId));
  await store.cancellations.forgetPending(dispatchId);
  expect(await store.cancellations.pending()).toEqual([]);
});
