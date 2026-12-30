/** @fileoverview Shared paths for the Redis scheduler and the Community TLA+ model. */

import assert from "node:assert/strict";

import { assign, initialTransition, setup, transition } from "xstate";

const rejected = ["bot", "policy", "disabled", "stale", "future", "cron", "alignment"];
const scenarios = [
  ...rejected.map((reason) => ({ reason, events: ["Reject"] })),
  { reason: "valid", events: ["Claim", "Dispatch", "Confirm"] },
  { reason: "valid", events: ["Claim", "Dispatch", "Unknown"] },
  { reason: "valid", events: ["Claim", "Change", "Withdraw"] },
  { reason: "valid", events: ["Handoff", "Claim", "Dispatch", "Confirm"] },
  { reason: "valid", events: ["Claim", "Handoff", "Withdraw"] },
  { reason: "valid", events: ["Claim", "Dispatch", "Handoff", "Unknown"] },
];
const context = { reason: "valid", writer: 1, owner: 0, calls: 0, receipt: "none" };

const scheduler = setup({
  types: { context, input: { reason: context.reason } },
  guards: {
    fresh: ({ context }) => context.reason === "valid",
    stale: ({ context }) => context.reason !== "valid",
    acquired: ({ context }) => context.writer === context.owner,
    eligible: ({ context }) => context.reason === "valid" && context.writer === context.owner,
    withdrawn: ({ context }) => context.reason !== "valid" || context.writer !== context.owner,
  },
  actions: {
    claim: assign({ receipt: "claimed", owner: ({ context }) => context.writer }),
    handoff: assign({ writer: 2 }),
    skip: assign({
      receipt: ({ context }) => (context.writer === context.owner ? "skipped" : "claimed"),
    }),
    unknown: assign({
      receipt: ({ context }) => (context.writer === context.owner ? "unknown" : "claimed"),
    }),
  },
}).createMachine({
  id: "community",
  context: ({ input }) => ({ ...context, reason: input.reason }),
  initial: "tick",
  states: {
    tick: {
      on: {
        Claim: { target: "claimed", guard: "fresh", actions: "claim" },
        Reject: { target: "skipped", guard: "stale" },
        Handoff: { actions: "handoff" },
      },
    },
    claimed: {
      on: {
        Dispatch: { target: "executing", guard: "eligible", actions: assign({ calls: 1 }) },
        Change: { actions: assign({ reason: "policy" }) },
        Withdraw: { target: "skipped", guard: "withdrawn", actions: "skip" },
        Handoff: { actions: "handoff" },
      },
    },
    executing: {
      on: {
        Confirm: {
          target: "confirmed",
          guard: "acquired",
          actions: assign({ receipt: "confirmed" }),
        },
        Unknown: { target: "unknown", actions: "unknown" },
        Handoff: { actions: "handoff" },
      },
    },
    confirmed: { type: "final" },
    skipped: { type: "final" },
    unknown: { type: "final" },
  },
});

/** Record the persisted marker as well as the local outcome. Lease loss separates them. */
export function communityPaths() {
  return scenarios.map(({ reason, events }) => {
    let [snapshot] = initialTransition(scheduler, { reason });
    const observe = () => ({ phase: snapshot.value, ...snapshot.context });
    const steps: { state: ReturnType<typeof observe>; action?: string }[] = [{ state: observe() }];
    for (const type of events) {
      assert.ok(snapshot.can({ type }), "Unexpected scheduler transition " + type);
      [snapshot] = transition(scheduler, snapshot, { type });
      steps.push({ state: observe(), action: type });
    }
    assert.equal(snapshot.status, "done");
    return steps;
  });
}
