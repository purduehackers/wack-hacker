/** @fileoverview Follow a specific memory from a sibling lookup through the final permission check. */

import assert from "node:assert/strict";

import { emptySessionView, foldEvents, type Fact, type JsonValue } from "eve/events";
import { assign, initialTransition, setup, transition } from "xstate";

import { archiveEvent, archiveTool, historyReset } from "../../agent/lib/alexandria.ts";
import { wireNull } from "../../lib/wire.ts";
/** Reconstruct the actual Eve event sequence for both session formats. */
export function sessionView(outputs: JsonValue[], sources?: JsonValue, reset?: string) {
  const facts: Fact[] = [];
  for (const [i, output] of outputs.entries()) {
    const turnId = "turn-" + i;
    const callId = "call-" + i;
    facts.push(
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId: "msg-" + i }, follows: wireNull },
      },
      {
        type: "call.requested",
        data: {
          callId,
          owner: { turnId },
          capability: {
            kind: "tool",
            name: sources === undefined ? "search_history" : archiveTool,
          },
        },
      },
      { type: "call.settled", data: { callId, outcome: "completed", output } },
    );
    if (sources)
      facts.push({
        type: "data.emitted",
        data: { kind: archiveEvent, value: { callId, sources } },
      });
  }
  if (reset) facts.push({ type: "data.emitted", data: { kind: historyReset, value: reset } });
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

const project = { scope: "parent", linked: true, verified: true };
const read = ["Read"] as const;
const scenarios = [
  { ...project, scope: "organization", events: ["Read", "Send"] },
  { ...project, scope: "organization", events: ["Read", "LoseSecond", "Send"] },
  { ...project, scope: "organization", events: ["Read", "LoseRole", "Send"] },
  { ...project, events: ["Read", "Send"] },
  { ...project, scope: "thread", events: read },
  { ...project, scope: "personal", events: read },
  { ...project, linked: false, events: read },
  { ...project, verified: false, events: read },
  { ...project, events: ["Read", "Narrow", "Send"] },
  { ...project, events: ["Read", "LoseRole", "Send"] },
  { ...project, events: ["Read", "LoseFirst", "Send"] },
  { ...project, events: ["Read", "LoseSecond", "Send"] },
  { ...project, events: ["Read", "Dispute", "Send"] },
  { ...project, events: ["Read", "Dispute", "Resolve", "Send"] },
] as const;

const context = { ...project, shared: true, member: true, first: true, second: true, revision: 0 };

/** The revision belongs to the selected row. A resolved dispute requires a new lookup. */
const disclosure = setup({
  types: { context, input: project },
  guards: {
    sharedRecord: ({ context }) =>
      ["parent", "organization"].includes(context.scope) && context.linked && context.verified,
    current: ({ context }) =>
      context.shared &&
      context.member &&
      context.first &&
      context.second &&
      context.verified &&
      context.revision === 0,
    disputed: ({ context }) => !context.verified && context.revision === 1,
  },
}).createMachine({
  id: "disclosure",
  context: ({ input }) => ({ ...context, ...input }),
  initial: "requested",
  states: {
    requested: {
      on: {
        Read: [{ target: "queued", guard: "sharedRecord" }, { target: "rejected" }],
      },
    },
    queued: {
      on: {
        Narrow: { actions: assign({ shared: false }) },
        LoseRole: { actions: assign({ member: false }) },
        LoseFirst: { actions: assign({ first: false }) },
        LoseSecond: { actions: assign({ second: false }) },
        Dispute: { actions: assign({ verified: false, revision: 1 }) },
        Resolve: { guard: "disputed", actions: assign({ verified: true, revision: 2 }) },
        Send: [{ target: "delivered", guard: "current" }, { target: "withheld" }],
      },
    },
    delivered: { type: "final" },
    rejected: { type: "final" },
    withheld: { type: "final" },
  },
});

/** The TLA checker and the database tests consume the same complete XState observations. */
export function disclosurePaths() {
  return scenarios.map(({ events, ...input }) => {
    let [current] = initialTransition(disclosure, input);
    const observe = () => ({ phase: current.value, ...current.context });
    const start = { state: observe() };
    const steps = events.map((action) => {
      assert.ok(current.can({ type: action }), "Invalid disclosure event " + action);
      [current] = transition(disclosure, current, { type: action });
      return { action, state: observe() };
    });
    assert.equal(current.status, "done");
    return { input, start, steps };
  });
}
