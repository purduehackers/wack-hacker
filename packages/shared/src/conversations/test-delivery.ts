/** @fileoverview Start a real delivery against the isolated conversation fixture. */
import { expect } from "bun:test";

import { Result } from "better-result";

import { probeMessage } from "../../scripts/probe.ts";
import type { RenderIntent } from "../wire.ts";
import type { ConversationStore } from "./store.ts";

/** Leave the turn live with ingress released, before session acknowledgement or the first paint. */
export async function startTurn(store: ConversationStore, content = "original") {
  const continuationKey = "99999999999999700";
  const messageId = "99999999999999701";
  const userId = "99999999999999702";
  const message = {
    ...probeMessage({ continuationKey, messageId, userId }, content),
    anchorMessageId: "99999999999999703",
  };
  await store.delivery.enqueue(message);
  const claimed = await store.delivery.claim(continuationKey);
  if (Result.isError(claimed) || !claimed.value) return expect.unreachable("Expected a delivery");
  const { dispatchId } = claimed.value.payload;
  const admission = await store.delivery.markLive(continuationKey, dispatchId, messageId);
  if (admission.status !== "start") return expect.unreachable("Expected a live turn");
  await store.delivery.releaseIngress(continuationKey, admission.attempt);
  const parked = {
    continuationKey,
    dispatchId,
    messageId,
    sessionId: "session",
    eveTurnId: "turn",
  };
  const streaming: RenderIntent = {
    ...parked,
    revision: 1,
    phase: "streaming",
    text: "preview",
    activity: "",
  };
  const final: RenderIntent = { ...streaming, revision: 2, phase: "completed", text: "final" };
  async function park() {
    expect(await store.render.settleAndPark(final, parked)).toBe(final.revision);
  }
  return { message, parked, streaming, park, dispatchId, continuationKey };
}
