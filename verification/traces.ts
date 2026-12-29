/** @fileoverview Replay paths from the application conformance suite against the TLA+ transitions. */
import assert from "node:assert/strict";

import { initialTransition, transition, type AnyStateMachine } from "xstate";

import { mayDecide } from "../agent/lib/approvals.ts";
import { observation } from "../agent/lib/memory/capture.ts";
import { operationRequest } from "../agent/lib/providers/authorization.ts";
import { discordDestination, visibleDiscord } from "../agent/lib/providers/discord.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { receipt as providerReceipt } from "../agent/lib/providers/receipt.ts";
import { pendingCard, repaint, type PaintEvent } from "../gateway/paint.ts";
import { workContext } from "../gateway/route.ts";
import { advance, withCorrection, type Running } from "../gateway/work.ts";
import { effectRequest } from "../shared/effects.ts";
import { action, resume } from "../tests/machines/action.ts";
import { communityPaths } from "../tests/machines/community.ts";
import { memory } from "../tests/machines/memory.ts";
import { routine } from "../tests/machines/routine.ts";
import { work } from "../tests/machines/work.ts";
import * as disclosure from "./disclosure.ts";
import * as ownership from "./ownership.ts";
import * as question from "./question.ts";
import * as trigger from "./trigger.ts";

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

/** Changing the gateway lease cannot change the nonce or admit a stale acknowledgement. */
export function handoff(afterSend: boolean) {
  const row = pendingCard("a".repeat(64));
  const first = repaint(row, { type: "claim", claim: "first", now: 100 });
  const next = repaint(first, { type: "claim", claim: "second", now: 15_100 });
  const messageId = "100000000000000001";
  const late = { type: "ack", claim: "first", messageId, now: 16_000 } as const;
  assert.equal(repaint(next, late), next);
  const applied = repaint(next, { ...late, claim: "second" });
  assert.equal(applied.messageId, messageId);
  assert.equal(next.attempt, first.attempt);
  const claimed = { phase: first.phase, writer: 1, renderer: 1, copies: 0 };
  const sent = { ...claimed, phase: "sent", copies: 1 };
  const lost = { ...(afterSend ? sent : claimed), writer: 2 };
  const acquired = { ...lost, phase: next.phase, renderer: 2 };
  return via(
    [
      { ...claimed, phase: row.phase, renderer: 0 },
      claimed,
      ...(afterSend ? [sent] : []),
      lost,
      acquired,
      { ...acquired, phase: "sent", copies: 1 },
      { ...acquired, phase: applied.phase, copies: 1 },
    ],
    "Claim",
    ...(afterSend ? ["Send"] : []),
    "Handoff",
    "Reclaim",
    "Send",
    "Acknowledge",
  );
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
    handoff(false),
    handoff(true),
  ];
}

function correctionPath() {
  const job: Running = {
    phase: "running",
    parent: "room",
    thread: "thread",
    channel: "room",
    owner: "one",
    organizer: false,
    session: "session",
    source: "first",
    turn: "turn",
    at: 0,
    objective: "Chart totals",
  };
  const text = "Actually use last year's numbers.";
  const recorded = withCorrection(job, job, 1, text);
  assert.equal(withCorrection(job, { ...job, turn: "other" }, 1, text), job);
  const applied = advance(recorded, {
    kind: "pending",
    session: job.session,
    turn: job.turn,
    corrections: recorded.corrections,
    progress: {
      changes: 1,
      changeState: "applied",
      blocked: false,
      revision: 3,
      updatedAt: 1,
      milestones: [],
    },
  });
  assert.ok(applied.phase === "running");
  const view = workContext(applied, job);
  assert.equal(view.work?.corrections?.[0]?.text, text);
  assert.deepEqual(workContext(applied, { ...job, owner: "peer" }), {});
  return via(
    [
      { phase: "idle" },
      ...phases(work, "prepare", "pending"),
      { phase: "running", correction: "pinned", actor: 1, branch: 1 },
      { phase: "running", correction: "recorded", revision: recorded.accepted },
      { phase: "running", correction: view.work.changeState },
      { phase: "running", correction: "projected" },
      { phase: "paint" },
      { phase: "delivered" },
    ],
    "Admit",
    "Advance",
    "Advance",
    "Pin",
    "Record",
    "Apply",
    "Project",
    "Advance",
    "Advance",
  );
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
    correctionPath(),
  ];
}

/** A content edit invalidates the previous authorization, even with the same requester. */
function changedAnnouncement() {
  const edit = phases(action, "submit", "approve", "edit").map((state) => ({
    ...state,
    risk: "communication",
    approver: ["authorized", "invalidated"].includes(state.phase) ? "owner" : "none",
  }));
  const announcement = edit.at(-2);
  assert.ok(announcement);
  return via(
    [...edit.slice(0, -1), { ...announcement, revision: 1 }, ...edit.slice(-1)],
    "Evaluate",
    "Approve",
    "Edit",
    "Invalidate",
  );
}

/** A valid receipt survives revocation, but the old turn must not receive privileged data. */
function lostAudience() {
  const delivered = phases(action, "submit", "approve", "dispatch", "confirm");
  const receipt = delivered.at(-1);
  assert.ok(receipt);
  return via(
    [
      ...delivered,
      ...phases(resume, "closed").map(({ phase }) => ({
        ...receipt,
        sends: 1,
        receipt: true,
        access: false,
        resume: phase,
      })),
    ],
    "Evaluate",
    "Approve",
    "Dispatch",
    "Settle",
    "LoseAccess",
    "Resume",
  );
}

const room = { parent: "100000000000000001", thread: "100000000000000002" };
const scope = {
  organizer: true,
  ...room,
  owner: "100000000000000003",
  source: "100000000000000004",
};
const ids = { sessionId: "s", turnId: "t", callId: "c", interactionId: "i", expiresAt: 1 };

/** Replay provider acknowledgements through the effect machine, including conflicting nested evidence. */
function providerPaths() {
  const email = "resend__send-email";
  const cms = "cms__updateEvents";
  const cloud = "cloudflare__execute";
  const cases = [
    [email, { id: "test", sent: false }, "unknown"],
    [email, { id: "test", sent: true }, "accepted"],
    [email, { id: "test", status: "cancelled" }, "failed"],
    [email, { id: "test", status: "delivered" }, "delivered"],
    [cms, { id: "test", delivery: { sent: false } }, "unknown"],
    [cms, { id: "test" }, "unknown"],
    [cms, { id: "test", delivery: { sent: true } }, "accepted"],
    [
      cloud,
      { success: true, result: { message_id: "test", delivered: ["a"], permanent_bounces: ["b"] } },
      "unknown",
    ],
    [cloud, { success: true, result: { message_id: "test", queued: ["a"] } }, "accepted"],
  ] as const;
  return cases.map(([key, body, expected]) => {
    const op = remote.get(key);
    assert.ok(op);
    const args = { send: true, id: "test" };
    const proposal = operationRequest(op, scope, args, ids);
    assert.equal(proposal.risk, "high-impact");
    assert.ok(!mayDecide(proposal, scope.owner) && mayDecide(proposal, scope.source));
    const result = providerReceipt(op, body, args);
    assert.equal(
      result.status === "confirmed" ? result.providerReceipt.split(":")[1] : result.status,
      expected,
    );
    const path = phases(
      action,
      "submit",
      "approve",
      "dispatch",
      result.status === "confirmed" ? "confirm" : result.status === "failed" ? "fail" : "timeout",
    );
    return via(
      path.map((state, index) => ({
        ...state,
        risk: proposal.risk,
        policy: "second-party",
        approver: index >= 2 ? "peer" : "none",
        receipt: index === 4 && result.status === "confirmed",
      })),
      "Evaluate",
      "Approve",
      "Dispatch",
      "Settle",
    );
  });
}
function verifyDiscordPolicy() {
  assert.ok(discordDestination(room, { channel_id: room.parent }));
  assert.ok(!discordDestination(room, { channel_id: room.thread, topic: "bypass" }));
  assert.ok(
    !discordDestination(room, { actions: [{ metadata: { channel_id: "100000000000000007" } }] }),
  );
  const issue = remote.get("github__issue_write");
  assert.ok(issue);
  assert.equal(
    providerReceipt(issue, { id: 1, metadata: { status: "pending" } }).status,
    "confirmed",
  );
  assert.equal(
    providerReceipt(issue, { id: 1, metadata: { status: "pending", delivery: { sent: false } } })
      .status,
    "unknown",
  );
  const other = "100000000000000007";
  assert.ok(!discordDestination(room, { channel_id: [room.thread, other] }));
  assert.deepEqual(
    visibleDiscord(room, { channels: [{ id: other }, { id: room.parent }] }).unwrapOr({}),
    { channels: [{ id: room.parent }] },
  );
  assert.ok(!visibleDiscord(room, { messages: [{ channel_id: other }] }).isOk());
  const edit = remote.get("cms__updateEvents");
  const bulk = remote.get("discord__bulk_delete_messages");
  assert.ok(edit && bulk);
  assert.equal(operationRequest(edit, scope, { id: "1", title: "update" }, ids).risk, "write");
  assert.equal(
    operationRequest(edit, scope, { id: "1", data: { send: true } }, ids).risk,
    "high-impact",
  );
  assert.equal(operationRequest(bulk, scope, { channel_id: room.parent }, ids).risk, "high-impact");
  for (const kind of ["grant", "revoke"] as const) {
    const op = effectRequest(
      scope,
      { kind, roleId: "100000000000000005", memberId: "100000000000000006" },
      ids,
    );
    assert.equal(op.risk, "high-impact");
    assert.ok(!remote.has("discord__" + (kind === "grant" ? "assign_role" : "remove_role")));
  }
}
function effectPaths() {
  verifyDiscordPolicy();
  const revoked = interleave(phases(action, "submit", "approve", "revoke"), {
    grants: new Set(["peer", "provider", "audience", "turn"]),
  });
  const privileged = phases(action, "submit", "approve").map((state, index) => ({
    ...state,
    policy: "second-party",
    risk: "high-impact",
    approver: index === 2 ? "peer" : "none",
  }));
  const authorized = privileged.at(-1);
  assert.ok(authorized);
  const confirmed = phases(action, "submit", "approve", "dispatch", "confirm");
  const settled = confirmed.at(-1);
  assert.ok(settled);
  const timeout = phases(action, "submit", "approve", "dispatch", "timeout", "absent");
  const unknown = timeout.at(-2);
  const absent = timeout.at(-1);
  assert.ok(unknown && absent);
  const acknowledged = phases(resume, "unknown").at(-1);
  assert.ok(acknowledged);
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
    via(
      [
        ...privileged,
        ...confirmed.slice(privileged.length, -1),
        ...phases(resume, "crash", "confirmed").map(({ phase }) => ({
          ...settled,
          sends: 1,
          receipt: true,
          resume: phase,
        })),
      ],
      "Evaluate",
      "Approve",
      "Dispatch",
      "Settle",
      "Crash",
      "Resume",
    ),
    via(
      [
        ...privileged,
        { ...authorized, grants: new Set(["owner", "provider", "audience", "turn"]) },
        ...phases(action, "submit", "approve", "revoke").slice(-1),
      ],
      "Evaluate",
      "Approve",
      "Revoke",
      "Invalidate",
    ),
    changedAnnouncement(),
    via(
      [
        ...timeout.slice(0, -1),
        ...[unknown, absent].map((state) => ({
          ...state,
          sends: 1,
          receipt: false,
          resume: acknowledged.phase,
        })),
      ],
      "Evaluate",
      "Approve",
      "Dispatch",
      "Settle",
      "Resume",
      "Reconcile",
    ),
    lostAudience(),
    ...providerPaths(),
  ];
}

function classify(text: string, label?: "decision") {
  const phase = observation(text, label) === "discard" ? "discarded" : "candidate";
  return via([{ phase: label ? "labeled" : "abstained" }, { phase }], "Classify");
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
    classify("We decided to move Hack Night to BIDC, you nerds.", "decision"),
    classify("We decided to move Hack Night to the moon for the memes."),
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

/** Both Redis claim orders must remain reachable for each legacy key family. */
function overlapPaths() {
  return ["event", "schedule"].flatMap((slot) => {
    const start = { phase: "tick", reason: "valid", slot, legacy: "waiting", reserved: false };
    const old = { ...start, reserved: true, owner: 0, legacy: "won", receipt: "none" };
    const claim = { ...start, reserved: true, phase: "claimed", owner: 1, receipt: "claimed" };
    const confirmed = { ...claim, phase: "confirmed", receipt: "confirmed", calls: 1 };
    return [
      via([start, old, { ...old, phase: "skipped" }], "Legacy", "Occupied"),
      slot === "event"
        ? via([start, claim, { ...claim, legacy: "blocked" }], "Claim", "Legacy")
        : via(
            [
              start,
              claim,
              { ...claim, phase: "executing" },
              confirmed,
              { ...confirmed, legacy: "blocked" },
            ],
            "Claim",
            "Dispatch",
            "Confirm",
            "Legacy",
          ),
    ];
  });
}

/** A trace constrains observed fields only. The checker must find a path through all of them. */
export function traces(name: string): { state: { phase: string }; action?: string }[][] {
  switch (name) {
    case "Control":
      return controlPaths();
    case "Question":
      return question.paths();
    case "Effect":
      return effectPaths();
    case "Paint":
      return cards();
    case "Memory":
      return memoryPaths();
    case "Routine":
      return routinePaths();
    case "Disclosure":
      return disclosure.paths();
    case "Trigger":
      return trigger.paths();
    case "Ownership":
      return ownership.paths();
    case "Community":
      return [...communityPaths(), ...overlapPaths()];
    default:
      assert.fail("No conformance trace for " + name);
  }
}
