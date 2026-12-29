#!/usr/bin/env bun

/** @fileoverview Check render revisions and paint leases against the Redis Lua scripts. */

import { isPanic, panic, Result } from "better-result";

import { LeaseDuration } from "../src/conversations/lease.ts";
import { DeliveryReader } from "../src/conversations/readers/delivery.ts";
import { RenderReader } from "../src/conversations/readers/render.ts";
import { DeliveryWriter } from "../src/conversations/writers/delivery.ts";
import { RenderWriter } from "../src/conversations/writers/render.ts";
import type { ParkedPayload, RenderIntent } from "../src/wire.ts";
import { createProbe, probeMessage } from "./probe.ts";

const KEY = "99999999999999601";
const MESSAGE_ID = "99999999999999600";
const SESSION = "wrun_render_probe";
const TURN = "wturn_render_probe";

await using probe = createProbe(KEY);
const { check, report, redis, minted, scrub } = probe;
const deliveries = new DeliveryWriter(redis);
const deliveryRecord = new DeliveryReader(redis);
const writer = new RenderWriter(redis);
const reader = new RenderReader(redis);

const message = probeMessage(
  { continuationKey: KEY, messageId: MESSAGE_ID, userId: "99999999999999599" },
  "render probe",
);

/** The global ready set can include unrelated dispatches. */
async function advertised(dispatchId: string): Promise<boolean> {
  return (await reader.pending()).includes(dispatchId);
}

function intentFor(
  dispatchId: string,
  revision: number,
  phase: RenderIntent["phase"],
  text = "probe",
): RenderIntent {
  return {
    dispatchId,
    continuationKey: KEY,
    messageId: MESSAGE_ID,
    sessionId: SESSION,
    eveTurnId: TURN,
    revision,
    phase,
    text,
    activity: "",
  };
}

/** A question keeps the longer lease until the person answers. */
function asking(dispatchId: string, revision: number): RenderIntent {
  return {
    ...intentFor(dispatchId, revision, "streaming", "waiting for input…"),
    inputRequests: [
      {
        requestId: "req-probe",
        kind: "question",
        prompt: "probe?",
        recipientUserId: "99999999999999599",
        allowFreeform: true,
      },
    ],
  };
}

function parkedFor(dispatchId: string): ParkedPayload {
  return {
    continuationKey: KEY,
    sessionId: SESSION,
    messageId: MESSAGE_ID,
    dispatchId,
    eveTurnId: TURN,
  };
}

/** A live delivery, which is the only state `publish` will accept. */
async function liveDispatch(): Promise<string> {
  await deliveries.enqueue(message);
  const claimed = await deliveries.claim(KEY);
  if (Result.isError(claimed)) panic(claimed.error.message, claimed.error);
  if (claimed.value === undefined) panic("claim returned nothing");
  const { dispatchId } = claimed.value.payload;
  minted.add(dispatchId);
  await deliveries.markLive(KEY, dispatchId, MESSAGE_ID);
  return dispatchId;
}

await scrub();

// Publishing: the agent's side. The revision fence is the whole contract.
const dispatchId = await liveDispatch();
const published = await writer.publish(intentFor(dispatchId, 1, "streaming"));
check("publish is accepted", published.accepted, true);
check("publish wakes the renderer", published.shouldWake, true);
check("it advertises the dispatch", await advertised(dispatchId), true);
check("the intent is bounded", (await redis.pttl(`agent:render-intent:${dispatchId}`)) > 0, true);

const again = await writer.publish(intentFor(dispatchId, 1, "streaming"));
check("republishing the same frame is accepted", again.accepted, true);
// A lost HTTP notification must not leave the frame unpainted.
check("and nudges again, because the last nudge may have been lost", again.shouldWake, true);
const reused = await writer.publish(intentFor(dispatchId, 1, "streaming", "different"));
check("a reused revision with new content is refused", reused.accepted, false);
check("and answers with the stored revision", reused.behindRevision, 1);
const advanced = await writer.publish(intentFor(dispatchId, 2, "streaming", "second"));
check("a newer frame replaces it", advanced.accepted, true);
const readIntent = await reader.intent(dispatchId);
check("and reads back", Result.isOk(readIntent) && readIntent.value?.revision, 2);
// Revision 1 becomes stale only after Redis accepts revision 2.
check(
  "a straggler behind the current frame is dropped",
  (await writer.publish(intentFor(dispatchId, 1, "streaming"))).accepted,
  false,
);
const afterStraggler = await reader.intent(dispatchId);
check(
  "and leaves the current frame alone",
  Result.isOk(afterStraggler) && afterStraggler.value?.revision,
  2,
);
check("publishing pushes the turn lease out", (await redis.pttl(`agent:active:${KEY}`)) > 0, true);

// Painting: the bot's side.
const token = await writer.claim(dispatchId);
check("claim grants the paint lease", token !== undefined, true);
if (token === undefined) panic("could not claim the first paint");
check("a second painter is refused", (await writer.claim(dispatchId)) === undefined, true);
check("renew holds it", await writer.renew(dispatchId, token), true);
check("a stranger cannot renew it", await writer.renew(dispatchId, "not-the-holder"), false);

check(
  "checkpoint records the projection",
  await writer.checkpoint(dispatchId, token, { overflow: [], anchorMessageId: MESSAGE_ID }, 1),
  true,
);
const checkpointed = await reader.projection(dispatchId);
check(
  "and it reads back",
  Result.isOk(checkpointed) && checkpointed.value.anchorMessageId,
  MESSAGE_ID,
);
check(
  "a stranger cannot checkpoint",
  await writer.checkpoint(dispatchId, "not-the-holder", { overflow: [] }, 1),
  false,
);

// The property that strands conversations when it is wrong.
check(
  "completing behind the current intent reports newer",
  await writer.complete({
    dispatchId,
    claimToken: token,
    projection: { overflow: [], anchorMessageId: MESSAGE_ID },
    appliedRevision: 1,
    terminal: false,
  }),
  "newer",
);
check("so the dispatch stays advertised", await advertised(dispatchId), true);

const second = await writer.claim(dispatchId);
if (second === undefined) panic("could not claim the newer paint");
check(
  "catching up settles it",
  await writer.complete({
    dispatchId,
    claimToken: second,
    projection: { overflow: [], anchorMessageId: MESSAGE_ID },
    appliedRevision: 2,
    terminal: false,
  }),
  "caught-up",
);
check("the dispatch is no longer advertised", await advertised(dispatchId), false);
check("a non-terminal paint records no outcome", await reader.outcome(dispatchId), undefined);
check(
  "a lost lease refuses the completion",
  await writer.complete({
    dispatchId,
    claimToken: second,
    projection: { overflow: [] },
    appliedRevision: 2,
    terminal: false,
  }),
  "lost",
);

// Parking: the terminal frame and the hand-off to a person, atomically.
const settled = await writer.settleAndPark(
  intentFor(dispatchId, 3, "completed", "done"),
  parkedFor(dispatchId),
);
check("settle returns the revision it landed on", settled, 3);
check("it parks the delivery", (await redis.exists(`agent:parked:${KEY}`)) === 1, true);
// A parked marker outliving its record is invariant I5: `complete` can never
// fence against it again, so it is both unusable and uncollectable.
check("with a bounded marker", (await redis.pttl(`agent:parked:${KEY}`)) > 0, true);
check("and re-advertises the paint", await advertised(dispatchId), true);
const [streaming] = await Promise.allSettled([
  writer.settleAndPark(intentFor(dispatchId, 4, "streaming"), parkedFor(dispatchId)),
]);
check(
  "a streaming intent cannot settle",
  streaming.status === "rejected" && isPanic(streaming.reason) && streaming.reason.message,
  "cannot settle a streaming render intent",
);

const terminal = await writer.claim(dispatchId);
if (terminal === undefined) panic("could not claim the terminal paint");
check(
  "the terminal paint settles",
  await writer.complete({
    dispatchId,
    claimToken: terminal,
    projection: { overflow: [], anchorMessageId: MESSAGE_ID },
    appliedRevision: 3,
    terminal: true,
  }),
  "caught-up",
);
check("and records a durable outcome", await reader.outcome(dispatchId), "applied");

// Release and discard, the two ways a paint ends without applying.
await scrub();
const spare = await liveDispatch();
await writer.publish(intentFor(spare, 1, "streaming"));
const held = await writer.claim(spare);
if (held === undefined) panic("could not claim a paint to release");
check("release gives the lease back", await writer.release(spare, held), true);
check("releasing twice is refused", await writer.release(spare, held), false);
const replacement = await writer.claim(spare);
if (replacement === undefined) panic("could not reclaim the paint");
check("old painter cannot discard it", await writer.discard(spare, held), false);

await writer.discard(spare, replacement);
check("discard records the outcome", await reader.outcome(spare), "discarded");
check("and withdraws the dispatch", await advertised(spare), false);
check("the intent survives, bounded", (await redis.pttl(`agent:render-intent:${spare}`)) > 0, true);

/** A fast Redis can process two publishes within one millisecond. Check each lease against its own call. */
async function checkLease(label: string, intent: RenderIntent, durationMs: number): Promise<void> {
  const start = Date.now();
  const publication = await writer.publish(intent);
  const end = Date.now();
  const expiry = (await deliveryRecord.read(KEY))?.turn.expiresAtMs;
  check(
    label,
    publication.accepted &&
      expiry !== undefined &&
      expiry >= start + durationMs &&
      expiry <= end + durationMs,
    true,
  );
}

// Nothing refreshes the lease while the bot waits for a person to answer.
await scrub();
const asked = await liveDispatch();
await checkLease(
  "a streaming frame uses the turn lease",
  intentFor(asked, 1, "streaming"),
  LeaseDuration.Turn,
);
await checkLease(
  "a question holds the conversation on the person lease",
  asking(asked, 2),
  LeaseDuration.Person,
);
await checkLease(
  "an answer restores the turn lease",
  intentFor(asked, 3, "streaming", "answered"),
  LeaseDuration.Turn,
);

// The wedge this replaced: the publisher's revision counter only advances on a
// publish that lands, so anything that knocked it back — a retried step, a
// restored checkpoint — left every later attempt re-offering a number Redis had
// already seen, and the turn never showed anything again.
await scrub();
const wedged = await liveDispatch();
await writer.publish(intentFor(wedged, 1, "streaming"));
await writer.publish(intentFor(wedged, 2, "streaming", "second"));
const behind = await writer.publish(intentFor(wedged, 2, "streaming", "counter fell behind"));
check("a publisher behind the stored revision is refused", behind.accepted, false);
check("and told what Redis holds, so it can resync", behind.behindRevision, 2);
const resynced = await writer.publish(
  intentFor(wedged, (behind.behindRevision ?? 0) + 1, "streaming", "resynced"),
);
check("so the very next attempt lands", resynced.accepted, true);
const afterResync = await reader.intent(wedged);
check(
  "carrying what it was trying to say",
  Result.isOk(afterResync) && afterResync.value?.text,
  "resynced",
);

report("the render writer moves a paint through every transition it owns");
