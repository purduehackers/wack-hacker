/** @fileoverview Replay paths from the application conformance suite against the TLA+ transitions. */
import assert from "node:assert/strict";

import { initialTransition, transition, type AnyStateMachine } from "xstate";

import { pendingCard, repaint, type PaintEvent } from "../gateway/paint.ts";
import { action } from "../tests/machines/action.ts";
import { memory } from "../tests/machines/memory.ts";
import { routine } from "../tests/machines/routine.ts";
import { work } from "../tests/machines/work.ts";

/** Bind each observed transition to its model action, including changes with the same phase. */
function via<T extends { phase: string }>(path: T[], ...actions: string[]) {
  assert.equal(actions.length + 1, path.length);
  return path.map((state, index) => {
    if (!index) return { state };
    const action = actions[index - 1];
    assert.ok(action);
    return { state, action };
  });
}

/** The SQL and Redis tests use these same XState machines as their expected states. */
function phases(machine: AnyStateMachine, ...events: string[]) {
  let [current] = initialTransition(machine);
  const path = [{ phase: String(current.value) }];
  for (const type of events) {
    assert.ok(current.can({ type }), machine.id + " cannot take " + type);
    [current] = transition(machine, current, { type });
    path.push({ phase: String(current.value) });
  }
  return path;
}

/** Time and policy can change before the worker commits the terminal transition. */
function interleave(
  path: ReturnType<typeof phases>,
  change:
    | { expired: true }
    | { lifetime: "elapsed" }
    | { enabled: false }
    | { grants: Set<string> },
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
  const path: (ReturnType<typeof observe> & { window?: string })[] = [observe(row.phase)];
  const actions = [];
  const names = {
    claim: "Claim",
    close: "Supersede",
    ack: "Acknowledge",
    release: "LoseAck",
    discard: "Finish",
  };
  for (const event of events) {
    // If access checks outlast the nonce window, the writer must skip the second send.
    if (
      event.type === "release" &&
      event.now !== undefined &&
      row.attempt !== undefined &&
      event.now - row.attempt >= 90_000
    ) {
      path.push({ ...observe(row.phase), window: "expired" });
      row = repaint(row, event);
      path.push(observe(row.phase));
      actions.push("Elapsed", "Finish");
      continue;
    }
    if (event.type === "ack" || event.type === "release") {
      path.push(observe("sent"));
      actions.push("Send");
    }
    actions.push(names[event.type]);
    row = repaint(row, event);
    path.push(observe(row.phase));
  }
  return via(path, ...actions);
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
    card(
      first,
      lost,
      { type: "claim", now: 89_100, claim: "slow" },
      { type: "release", now: 91_100, claim: "slow" },
    ),
  ];
}

function controlPaths() {
  const idle = { phase: "idle" };
  const start = ["Admit", "Advance", "Advance"];
  return [
    via(
      [idle, ...phases(work, "prepare", "pending", "answer", "acknowledge")],
      ...start,
      "Advance",
      "Advance",
    ),
    via(
      [idle, ...phases(work, "prepare", "pending", "lost", "timeout")],
      ...start,
      "Advance",
      "Advance",
    ),
    via(
      [
        idle,
        ...phases(work, "prepare", "pending"),
        { phase: "running", correction: "stop", actor: 1, branch: 1 },
        { phase: "paint", correction: "cancelled" },
        { phase: "retired" },
      ],
      ...start,
      "Pin",
      "Stop",
      "Advance",
    ),
    via([idle, ...phases(work, "prepare", "pending", "retire")], ...start, "LoseDestination"),
  ];
}

/** Role loss invalidates the operation while the turn stays active. Cancellation removes the turn. */
function effectPaths() {
  const revoked = interleave(phases(action, "submit", "approve", "revoke"), {
    grants: new Set(["peer", "provider", "audience", "turn"]),
  });
  return [
    via(
      phases(action, "submit", "approve", "dispatch", "timeout", "found"),
      "Evaluate",
      "Approve",
      "Dispatch",
      "Settle",
      "Reconcile",
    ),
    via(revoked, "Evaluate", "Approve", "Revoke", "Invalidate"),
    via(
      interleave(phases(action, "submit", "expire"), { expired: true }),
      "Evaluate",
      "Tick",
      "Invalidate",
    ),
    via(phases(action, "submit", "cancel"), "Evaluate", "Cancel"),
    via(phases(action, "submit", "approve", "cancel"), "Evaluate", "Approve", "Cancel"),
  ];
}

function memoryPaths() {
  return [
    via(
      phases(memory, "submit", "approve", "dispute", "resolve", "replace"),
      "Dream",
      "Review",
      "Invalidate",
      "Resolve",
      "Invalidate",
    ),
    via(phases(memory, "attest", "revoke"), "Review", "Invalidate"),
    via(
      interleave(phases(memory, "submit", "expire"), { lifetime: "elapsed" }),
      "Dream",
      "Tick",
      "Expire",
    ),
    via(phases(memory, "merge"), "RetireInput"),
  ];
}

/** Redis reservation and Discord dispatch are distinct from the SQL transitions. */
function routinePaths() {
  const start = ["DUE", "CLAIM", "investigating", "prepared"];
  const actions = ["Admit", "Claim", "Investigate", "Prepare", "Reserve"];
  const prepared = phases(routine, ...start);
  const reserve = { phase: "prepared", spent: 1, sends: 0 };
  const commitment = phases(routine, ...start, "submitted").at(-1);
  assert.ok(commitment);
  const submitted = [...prepared, reserve, { ...commitment, sends: 0 }];
  const sent = { phase: "submitted", sends: 1 };
  const terminal = (event: string) => {
    const state = phases(routine, ...start, "submitted", event).at(-1);
    assert.ok(state);
    return state;
  };
  const recovered = phases(routine, ...start, "RECOVER", "investigating", "prepared", "submitted");
  return [
    via(
      [...submitted, sent, terminal("completed")],
      ...actions,
      "Submit",
      "Publish",
      "Acknowledge",
    ),
    via([...submitted, sent, terminal("RECOVER")], ...actions, "Submit", "Publish", "Timeout"),
    via(
      interleave(phases(routine, "DUE", "CLAIM", "cancelled"), { enabled: false }),
      "Admit",
      "Claim",
      "Disable",
      "Skip",
    ),
    via(
      [
        ...submitted,
        { phase: "submitted", answered: true, sends: 0 },
        { ...terminal("cancelled"), sends: 0 },
      ],
      ...actions,
      "Submit",
      "HumanAnswers",
      "Withdraw",
    ),
    via(
      [
        ...prepared,
        reserve,
        { phase: "abandoned" },
        ...recovered.slice(prepared.length),
        sent,
        { ...terminal("completed"), spent: 1, worker: 2 },
      ],
      ...actions,
      "Crash",
      "Recover",
      "Investigate",
      "Prepare",
      "Submit",
      "Publish",
      "Acknowledge",
    ),
  ];
}

/** A trace constrains observed fields only. The checker must find a path through all of them. */
export function traces(name: string) {
  switch (name) {
    case "Control":
      return controlPaths();
    case "Effect":
      return effectPaths();
    case "Paint":
      return cards();
    case "Memory":
      return memoryPaths();
    case "Routine":
      return routinePaths();
    default:
      assert.fail("No conformance trace for " + name);
  }
}
