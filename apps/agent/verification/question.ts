/** @fileoverview Replay Discord input reservation against the same machine as the gateway tests. */

import assert from "node:assert/strict";

import { initialTransition, transition } from "xstate";

import { question } from "../tests/machines/question.ts";

const invalidations = {
  Expire: "expired",
  Supersede: "stale",
  Revoke: "revoked",
  RequireApproval: "approval",
} as const;

type Start = "none" | "speaker" | "thread" | "reference";
type Invalidation = keyof typeof invalidations;
type Issue = Start | (typeof invalidations)[Invalidation];
type Step =
  | Invalidation
  | "Ignore"
  | "Reserve"
  | "Compete"
  | "Reject"
  | "Respond"
  | "Acknowledge"
  | "LoseAck"
  | "Retry";

export const coverage = [
  "ignored",
  "ignored",
  "ignored",
  "answered",
  "answered",
  "answered",
  "rejected",
  "rejected",
  "rejected",
  "rejected",
];
export const requiredSteps = [
  "Ignore",
  "Reserve Respond Acknowledge",
  "Reserve Compete Respond Acknowledge",
  "Reserve Respond LoseAck Retry",
  "Reserve Expire Reject",
  "Reserve Supersede Reject",
  "Reserve Revoke Reject",
  "Reserve RequireApproval Reject",
];

export const witnesses = {
  speaker: "Reserve",
  thread: "Reserve",
  reference: "Reserve",
  reservation: "Reserve Compete",
  expiry: "Reserve Expire Respond",
  prompt: "Reserve Supersede Respond",
  audience: "Reserve Revoke Respond",
  approval: "Reserve RequireApproval Respond",
  idempotency: "Reserve Respond LoseAck Retry",
};

function invalidates(step: Step): step is Invalidation {
  return Object.hasOwn(invalidations, step);
}

function path(start: Start, ...steps: Step[]) {
  let [snapshot] = initialTransition(question);
  let issue: Issue = start;
  let contested = false;
  let writes = 0;
  const observe = () => ({ phase: snapshot.value, issue, contested, writes });
  const trace: { state: ReturnType<typeof observe>; action?: Step }[] = [{ state: observe() }];
  for (const action of steps) {
    const event = { type: action };
    assert.ok(snapshot.can(event), "Unexpected input transition " + action);
    [snapshot] = transition(question, snapshot, event);
    if (invalidates(action)) issue = invalidations[action];
    if (action === "Compete") contested = true;
    if (action === "Respond") writes++;
    trace.push({ state: observe(), action });
  }
  return trace;
}

/** The original answer stays pinned across races and a lost response acknowledgement. */
export function paths() {
  return [
    path("speaker", "Ignore"),
    path("thread", "Ignore"),
    path("reference", "Ignore"),
    path("none", "Reserve", "Respond", "Acknowledge"),
    path("none", "Reserve", "Compete", "Respond", "Acknowledge"),
    path("none", "Reserve", "Respond", "LoseAck", "Retry"),
    path("none", "Reserve", "Expire", "Reject"),
    path("none", "Reserve", "Supersede", "Reject"),
    path("none", "Reserve", "Revoke", "Reject"),
    path("none", "Reserve", "RequireApproval", "Reject"),
  ];
}
