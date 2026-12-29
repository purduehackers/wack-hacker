/** @fileoverview Replay paths from the application conformance suite against the TLA+ transitions. */
import assert from "node:assert/strict";

import { initialTransition, transition, type AnyStateMachine } from "xstate";

import { pendingCard, repaint, type PaintEvent } from "../gateway/paint.ts";
import { action } from "../tests/machines/action.ts";
import { memory } from "../tests/machines/memory.ts";
import { routine } from "../tests/machines/routine.ts";
import { work } from "../tests/machines/work.ts";

/** The SQL and Redis tests use these same XState machines as their expected states. */
function phases(machine: AnyStateMachine, ...events: string[]) {
  let [current] = initialTransition(machine);
  const path = [{ phase: current.value }];
  for (const type of events) {
    assert.ok(current.can({ type }), machine.id + " cannot take " + type);
    [current] = transition(machine, current, { type });
    path.push({ phase: current.value });
  }
  return path;
}

/** Time and policy can change before the worker commits the terminal transition. */
function interleave(
  path: ReturnType<typeof phases>,
  change: { expired: true } | { lifetime: "elapsed" } | { enabled: false },
) {
  const before = path.at(-2);
  assert.ok(before);
  return [...path.slice(0, -1), { ...before, ...change }, ...path.slice(-1)];
}

/** The Discord call sits between the persisted claim and its acknowledgement or release. */
function card(...events: PaintEvent[]) {
  let row = pendingCard("a".repeat(64));
  const observe = (phase: string) => ({
    phase: phase === "discarded" ? "retired" : phase,
    applied: row.appliedRevision,
    desired: row.desiredRevision,
  });
  const path = [observe(row.phase)];
  for (const event of events) {
    if (event.type === "ack" || event.type === "release") path.push(observe("sent"));
    row = repaint(row, event);
    path.push(observe(row.phase));
  }
  return path;
}

/** A lost reply can precede either a nonce retry or a superseded review. */
function cards() {
  const first = { type: "claim", now: 100, claim: "first" } as const;
  const lost = { type: "release", claim: "first" } as const;
  const close = { type: "close" } as const;
  const messageId = "100000000000000001";
  return [
    card(close),
    card(first, lost, close),
    card(
      first,
      lost,
      { type: "claim", now: 200, claim: "retry" },
      { type: "ack", now: 300, claim: "retry", messageId },
      close,
      { type: "claim", now: 100_000, claim: "edit" },
      { type: "ack", now: 100_100, claim: "edit", messageId },
    ),
  ];
}

/** A trace constrains observed fields only. The checker must find a path through all of them. */
export function traces(name: string) {
  switch (name) {
    case "Control":
      return [
        [{ phase: "idle" }, ...phases(work, "prepare", "pending", "answer", "acknowledge")],
        [{ phase: "idle" }, ...phases(work, "prepare", "pending", "lost", "timeout")],
        [
          { phase: "idle" },
          ...phases(work, "prepare", "pending"),
          { phase: "running", correction: "stop", actor: 1, branch: 1 },
          { phase: "paint", correction: "cancelled" },
          { phase: "retired" },
        ],
      ];
    case "Effect":
      return [
        phases(action, "submit", "approve", "dispatch", "timeout", "found"),
        phases(action, "submit", "approve", "revoke"),
        interleave(phases(action, "submit", "expire"), { expired: true }),
      ];
    case "Paint":
      return cards();
    case "Memory":
      return [
        phases(memory, "submit", "approve", "dispute", "resolve", "replace"),
        phases(memory, "attest", "revoke"),
        interleave(phases(memory, "submit", "expire"), { lifetime: "elapsed" }),
      ];
    case "Routine":
      return [
        phases(routine, "DUE", "CLAIM", "investigating", "prepared", "submitted", "completed"),
        phases(routine, "DUE", "CLAIM", "investigating", "prepared", "submitted", "RECOVER"),
        interleave(phases(routine, "DUE", "CLAIM", "cancelled"), { enabled: false }),
      ];
    default:
      assert.fail("No conformance trace for " + name);
  }
}
