/** @fileoverview Reproduce races between the delivery queue, renderer and recovery sweep. */
import { afterAll, expect, test } from "bun:test";

import { Result } from "better-result";

import { closeRedis } from "../redis/client.ts";
import { decodeInteractionPayload, decodeRenderIntent } from "../wire.ts";
import {
  activeKey,
  parkedKey,
  renderClaimKey,
  renderWritesKey,
  resetKey,
  renderIntentKey,
  renderRepaintKey,
  renderTargetKey,
  renderProjectionKey,
} from "./keys.ts";
import { allowsDelivery, allowsRender } from "./machines/index.ts";
import { startTurn } from "./test-delivery.ts";
import { conversationFixture, redisTest } from "./test-redis.ts";

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

redisTest(
  "completion during a reset leaves diverted messages visible when the barrier lapses",
  async () => {
    await using f = conversationFixture();
    const { store, redis } = f;
    const { continuationKey, dispatchId, message, park, parked } = await startTurn(store);
    await park();
    const claimToken = await store.render.claim(dispatchId);
    if (!claimToken) return expect.unreachable("Expected a paint lease");
    await store.render.complete({
      dispatchId,
      claimToken,
      projection: { overflow: [] },
      appliedRevision: 2,
      terminal: true,
    });
    await store.delivery.beginReset(continuationKey);
    const followup = { ...message, messageId: "99999999999999704" };
    await store.delivery.enqueue(followup);
    expect(await store.delivery.complete(parked)).toBe("completed");
    expect(await store.delivery.claim(continuationKey)).toEqual(Result.ok(undefined));
    await redis.del(resetKey(continuationKey));
    expect(await store.deliveries.conversations()).toContain(continuationKey);
    const next = await store.delivery.claim(continuationKey);
    expect(next).toMatchObject({ value: { payload: { messageId: followup.messageId } } });
  },
);

redisTest("a stale reconciliation cannot remove a newly parked turn", async () => {
  await using f = conversationFixture();
  const { store } = f;
  const { continuationKey, park } = await startTurn(store);
  expect(await store.deliveries.parked(continuationKey)).toBeUndefined();
  await park();
  await store.delivery.unadvertise(continuationKey);
  expect(await store.deliveries.awaitingReconcile()).toContain(continuationKey);
});

redisTest("reset retires the old render intent, advertisement and lease together", async () => {
  await using f = conversationFixture();
  const { store } = f;
  const { continuationKey, dispatchId, streaming } = await startTurn(store);
  await store.render.publish(streaming);
  const token = await store.render.claim(dispatchId);
  if (!token) return expect.unreachable("Expected a paint lease");
  expect(await store.render.renew(dispatchId, token)).toBe(true);
  expect(await f.redis.exists(renderWritesKey(dispatchId))).toBe(1);
  const resetId = await store.delivery.beginReset(continuationKey);
  expect(await store.resetCutoverStatus(continuationKey, resetId)).toBe("ready");
  expect(await store.delivery.commitReset(continuationKey, resetId)).toBe(true);
  expect(await f.redis.exists(renderWritesKey(dispatchId))).toBe(0);
  expect(await store.renders.pending()).toEqual([]);
  expect(await store.renders.intent(dispatchId)).toEqual(Result.ok(undefined));
  expect(await store.render.renew(dispatchId, token)).toBe(false);
  expect(await store.render.checkpoint(dispatchId, token, { overflow: [] }, 0)).toBe(false);
  expect(await store.renders.pending()).toEqual([]);
});

redisTest(
  "a streaming takeover keeps the one-way edit required until terminal confirmation",
  async () => {
    await using f = conversationFixture();
    const { store, redis } = f;
    const { dispatchId, streaming, message, park } = await startTurn(store);
    const projection = { anchorMessageId: message.anchorMessageId, overflow: [] };
    await store.render.publish(streaming);
    const old = await store.render.claim(dispatchId);
    if (!old) return expect.unreachable("Expected a preview lease");
    await store.render.renew(dispatchId, old, message.anchorMessageId);
    expect(await redis.pttl(renderWritesKey(dispatchId))).toBeGreaterThan(0);
    await redis.del(renderClaimKey(dispatchId));
    const token = await store.render.claim(dispatchId);
    if (!token) return expect.unreachable("Expected a new lease");
    expect(store.render.needsSeal(token)).toBe(true);
    await store.render.complete({
      dispatchId,
      claimToken: token,
      projection,
      appliedRevision: 1,
      terminal: false,
    });
    expect(await redis.pttl(renderRepaintKey(dispatchId))).toBeGreaterThan(0);
    await park();
    const claimToken = await store.render.claim(dispatchId);
    if (!claimToken) return expect.unreachable("Expected a terminal lease");
    expect(store.render.needsSeal(claimToken)).toBe(true);
    const completion = { dispatchId, claimToken, projection, appliedRevision: 2, terminal: true };
    expect(await store.render.complete(completion)).toBe("deferred");
    expect(await store.renders.pending()).toEqual([dispatchId]);
    expect(await store.renders.outcome(dispatchId)).toBeUndefined();
    const retry = await store.render.claim(dispatchId);
    if (!retry) return expect.unreachable("Expected a repair lease");
    expect(await store.render.checkpoint(dispatchId, old, projection, 0)).toBe(false);
    const final = { ...projection, sealed: true };
    expect(await store.render.checkpoint(dispatchId, retry, final, 1)).toBe(true);
    expect(
      await store.render.complete({ ...completion, claimToken: retry, projection: final }),
    ).toBe("caught-up");
    expect(await store.render.checkpoint(dispatchId, old, projection, 0)).toBe(false);
    expect(await store.renders.outcome(dispatchId)).toBe("applied");
    expect(await store.renders.pending()).toEqual([]);
    expect(await redis.exists(renderRepaintKey(dispatchId), renderWritesKey(dispatchId))).toBe(0);
    for (const key of [renderIntentKey, renderProjectionKey, renderTargetKey]) {
      expect(await redis.pttl(key(dispatchId))).toBeGreaterThan(0);
    }
  },
);

redisTest("reset clears an abandoned edit and ignores the former painter", async () => {
  await using f = conversationFixture();
  const { store, redis } = f;
  const { dispatchId, streaming, message, continuationKey } = await startTurn(store);
  await store.render.publish(streaming);
  const token = await store.render.claim(dispatchId);
  if (!token) return expect.unreachable("Expected a preview lease");
  await store.render.renew(dispatchId, token, message.anchorMessageId);
  await redis.del(renderClaimKey(dispatchId));
  await store.render.claim(dispatchId);
  expect(await redis.exists(renderRepaintKey(dispatchId))).toBe(1);
  const resetId = await store.delivery.beginReset(continuationKey);
  expect(await store.delivery.commitReset(continuationKey, resetId)).toBe(true);
  expect(await store.render.checkpoint(dispatchId, token, { overflow: [] }, 0)).toBe(false);
  expect(await redis.exists(renderRepaintKey(dispatchId))).toBe(0);
  expect(await store.renders.pending()).toEqual([]);
});

redisTest("stale recovery cannot announce another dispatch or consume its report", async () => {
  await using f = conversationFixture();
  const { store } = f;
  const { continuationKey, dispatchId, message } = await startTurn(store);
  const previous = crypto.randomUUID();
  expect(
    (await store.delivery.markLive(continuationKey, dispatchId, message.messageId)).status,
  ).toBe("recovery-required");
  expect(await store.delivery.recover(continuationKey, previous)).toEqual(Result.ok(undefined));
  expect(await store.renders.intent(previous)).toEqual(Result.ok(undefined));
  expect((await store.deliveries.read(continuationKey))?.recoveryReported).toBeUndefined();
  expect(await store.delivery.recover(continuationKey, dispatchId)).toMatchObject({
    value: { dispatchId },
  });
  expect(await store.renders.pending()).toEqual([dispatchId]);
});

redisTest("the parked marker expires at the original delivery deadline", async () => {
  await using f = conversationFixture();
  const { continuationKey, park } = await startTurn(f.store);
  const active = activeKey(continuationKey);
  await f.redis.expire(active, 60);
  await park();
  const sameDeadline = await f.redis.eval(
    'return redis.call("PTTL", KEYS[1]) == redis.call("PTTL", KEYS[2]) and 1 or 0',
    [active, parkedKey(continuationKey)],
    [],
  );
  expect(sameDeadline).toBe(1);
});

for (const size of [129, 512, 513]) {
  redisTest(`wire and both answer receipts agree on a ${size}-character request ID`, async () => {
    await using f = conversationFixture();
    const { store } = f;
    const { dispatchId, continuationKey, message, streaming } = await startTurn(store);
    const requestId = "x".repeat(size);
    const recipientUserId = message.principal.userId;
    const interactionId = "99999999999999705";
    const intent = decodeRenderIntent({
      ...streaming,
      inputRequests: [
        { kind: "question", requestId, recipientUserId, prompt: "Answer?", allowFreeform: true },
      ],
    });
    const answer = decodeInteractionPayload({
      interactionId,
      requestId,
      continuationKey,
      dispatchId,
      authChannelId: continuationKey,
      principal: message.principal,
      freeform: "yes",
      renderRevision: 1,
    });
    expect(Result.isOk(intent)).toBe(size <= 512);
    expect(Result.isOk(answer)).toBe(size <= 512);
    if (Result.isError(intent) || Result.isError(answer)) return;
    await store.render.publish(intent.value);
    expect(
      await store.hitl.claim({
        dispatchId,
        continuationKey,
        revision: 1,
        requestIndex: 0,
        requestId,
        recipientUserId,
        interactionId,
      }),
    ).toBe("acquired");
    expect((await store.interaction.claim(answer.value)).claim).toBe("claimed");
    expect(await store.interactions.receipt(interactionId)).toMatchObject({ value: { requestId } });
  });
}

test("the delivery model allows a late confirmation after parking", () => {
  expect(
    allowsDelivery(
      "parked",
      { sessionId: "session", renderSettled: false },
      { type: "CONFIRM_SESSION" },
    ),
  ).toBe("parked");
});

test("publishing a newer intent leaves the paint lease claimed in the render model", () => {
  expect(
    allowsRender(
      "claimed",
      { desiredRevision: 2, appliedRevision: 0, terminal: true },
      { type: "PUBLISH" },
    ),
  ).toBe("claimed");
});
