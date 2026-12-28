/** @fileoverview Create a rendered, live turn for Redis and loopback cancellation tests. */
import { expect } from "bun:test";

import { panic, Result } from "better-result";

import { probeMessage } from "../../scripts/probe.ts";
import type { CancelRequestPayload, RenderIntent } from "../wire.ts";
import type { ExecutionBinding } from "./records/execution.ts";
import type { conversationFixture } from "./test-redis.ts";

/** Use the actual origin digest when the test also exercises HTTP routing. */
export async function prepareCancellation(
  { redis, store }: ReturnType<typeof conversationFixture>,
  originHash = "e".repeat(64),
) {
  const continuationKey = "99999999999999700";
  const messageId = "99999999999999701";
  const userId = "99999999999999702";
  const message = probeMessage({ continuationKey, messageId, userId }, "Stop this turn");
  await store.delivery.enqueue(message);
  const claimed = await store.delivery.claim(continuationKey);
  if (Result.isError(claimed) || !claimed.value) return panic("Expected a queued delivery");
  const { dispatchId } = claimed.value.payload;
  const sessionId = "cancel-session";
  const eveTurnId = "first-turn";
  const binding: ExecutionBinding = {
    version: 1,
    identity: {
      id: "test",
      projectId: "test",
      runtime: "eve-1.30.0",
      sandbox: "vercel-sandbox-v1",
    },
    generation: crypto.randomUUID(),
    originHash,
    sessionId,
  };
  expect(await store.execution.bind(continuationKey, binding)).toEqual(Result.ok(binding));
  expect(await store.execution.pinDispatch(continuationKey, dispatchId)).toEqual(
    Result.ok(binding),
  );
  const admission = await store.delivery.markLive(continuationKey, dispatchId, messageId);
  if (admission.status !== "start") return panic("Expected a live delivery");
  expect(
    await store.execution.confirmSession(
      continuationKey,
      dispatchId,
      binding.generation,
      sessionId,
      messageId,
    ),
  ).toBe(true);
  expect(await store.delivery.releaseIngress(continuationKey, admission.attempt)).toBe(true);
  const parked = { continuationKey, messageId, dispatchId, sessionId, eveTurnId };
  const intent: RenderIntent = {
    ...parked,
    revision: 1,
    phase: "streaming",
    text: 'Previous output includes "revision": 42.',
    activity: "Awaiting approval",
    authorizations: [],
    inputRequests: [
      {
        requestId: "approval",
        recipientUserId: userId,
        kind: "tool-approval",
        prompt: "Proceed?",
        options: [{ id: "yes", label: "Yes" }],
      },
    ],
  };
  const anchorMessageId = "99999999999999703";
  const payload: CancelRequestPayload = {
    continuationKey,
    dispatchId,
    sessionId,
    eveTurnId,
    anchorMessageId,
    channelId: continuationKey,
    renderRevision: intent.revision,
    interactionId: "99999999999999704",
    principal: message.principal,
  };
  async function paint(appliedRevision: number, terminal: boolean) {
    const claimToken = await store.render.claim(dispatchId);
    if (!claimToken) return panic("Expected render ownership");
    return store.render.complete({
      dispatchId,
      claimToken,
      projection: { anchorMessageId, overflow: [] },
      appliedRevision,
      terminal,
    });
  }
  expect(
    (await store.render.publish(intent, { capability: "exact-turn-cancel-v1" })).accepted,
  ).toBe(true);
  expect(await paint(1, false)).toBe("caught-up");
  return { redis, store, binding, intent, parked, payload, paint, continuationKey, dispatchId };
}
