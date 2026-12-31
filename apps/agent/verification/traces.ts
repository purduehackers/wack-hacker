/** @fileoverview Replay paths from the application conformance suite against the TLA+ transitions. */

import assert from "node:assert/strict";

import { via } from "@wack/verification/check.ts";
import { initialTransition, transition, type AnyStateMachine } from "xstate";

import { operationFacts, operationRequest } from "../agent/lib/providers/authorization.ts";
import { discordDestination } from "../agent/lib/providers/discord.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { receipt as providerReceipt } from "../agent/lib/providers/receipt.ts";
import { providerReview } from "../agent/lib/providers/review.ts";
import {
  closedCard,
  reviewCopy,
  reviewCard,
  pendingCard,
  repaint,
  type PaintEvent,
} from "../gateway/paint.ts";
import { notice } from "../gateway/progress.ts";
import { workContext } from "../gateway/route.ts";
import {
  advance,
  pin,
  type Received,
  withCorrection,
  type Ready,
  type Running,
} from "../gateway/work.ts";
import { mayDecide } from "../lib/approvals.ts";
import { effectRequest } from "../lib/effects.ts";
import { observation } from "../lib/memory/capture.ts";
import { approvalNote, decide, reviewer } from "../lib/policy.ts";
import { address } from "../lib/wire.ts";
import { action, resume } from "../tests/machines/action.ts";
import { memory } from "../tests/machines/memory.ts";
import { routine } from "../tests/machines/routine.ts";
import { work } from "../tests/machines/work.ts";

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
export function cards() {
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

function progressPath() {
  const job: Ready = {
    phase: "ready",
    parent: "room",
    channel: "room",
    thread: "thread",
    source: "first",
    owner: "one",
    organizer: false,
    at: 0,
    objective: "Check event times",
  };
  assert.equal(notice(job, undefined).kind, "quiet");
  const admitted = advance(job, { kind: "pending", session: "session" });
  assert.ok(admitted.phase === "running");
  const start = notice(admitted, undefined);
  assert.ok(start.kind === "announce");
  const running = advance(
    { ...admitted, notices: { at: 0 }, recap: true },
    {
      kind: "pending",
      session: "session",
      turn: "turn",
      progress: {
        phase: "running",
        revision: 1,
        updatedAt: 1000,
        changes: 0,
        blocked: false,
        milestones: [{ activity: "cms", state: "confirmed", at: 1000 }],
      },
    },
  );
  assert.ok(running.phase === "running" && running.progress);
  const snapshot = running.progress;
  assert.equal(
    notice({ ...running, progress: { ...snapshot, blocked: true } }, undefined).kind,
    "quiet",
  );
  assert.equal(
    notice({ ...running, progress: { ...snapshot, milestones: [] } }, undefined).kind,
    "quiet",
  );
  for (const state of ["unknown", "started", "failed", "attempted"] as const) {
    const progress = { ...snapshot, milestones: [{ activity: "cms" as const, state, at: 1000 }] };
    assert.equal(notice({ ...running, progress }, undefined).kind, "quiet");
  }
  const update = notice(running, undefined);
  assert.ok(update.kind === "consider" && update.context.results[0]?.activity === "cms");
  const skipped = {
    ...snapshot,
    revision: 2,
    milestones: [
      ...snapshot.milestones,
      { activity: "cms", state: "confirmed", at: 2000 } as const,
    ],
  };
  const resumed = { ...running, progress: skipped };
  assert.equal(notice(resumed, snapshot).kind, "consider");
  assert.equal(notice(resumed, skipped).kind, "quiet");
  const progress = {
    ...skipped,
    revision: 3,
    milestones: [
      ...skipped.milestones,
      { activity: "discord", state: "confirmed", at: 3000 } as const,
    ],
  };
  const next = notice({ ...resumed, progress }, skipped);
  assert.ok(next.kind === "consider" && next.context.results[0]?.activity === "discord");
  const final = advance({ ...resumed, progress }, { kind: "answer", text: "Friday" });
  assert.equal(final.phase, "paint");
  return via(
    [
      { phase: "idle" },
      { phase: "received" },
      { phase: job.phase, reviewed: 0 },
      { phase: running.phase, reviewed: 1 },
      { phase: running.phase, reviewed: 1 + snapshot.revision },
      { phase: resumed.phase, reviewed: 1 + skipped.revision },
      { phase: resumed.phase, lease: 2, reviewed: 1 + skipped.revision },
      { phase: resumed.phase, lease: 2, reviewed: 1 + progress.revision },
      { phase: final.phase },
      { phase: "delivered" },
    ],
    "Admit",
    "Advance",
    "Advance",
    "Report",
    "Skip",
    "Restart",
    "Report",
    "Advance",
    "Advance",
  );
}

/** A direct reply still targets the waiting question after another task starts and the gateway restarts. */
function parallelPath() {
  const first: Running = {
    phase: "running",
    parent: "1",
    thread: "2",
    channel: "2",
    owner: "1",
    organizer: false,
    session: "session",
    source: "11",
    turn: "original",
    prompt: "question",
    at: 0,
    objective: "Chart totals",
  };
  const second = { ...first, source: "12", turn: "parallel", prompt: "another" };
  const parallel = address(first) !== address(second, true);
  const stop: Received = {
    phase: "received",
    channel: first.thread,
    parent: first.parent,
    owner: "3",
    source: "14",
    at: 1,
    implicit: true,
    answerTo: first.prompt,
    reference: "13",
  };
  pin(stop, [second, first]);
  assert.equal(stop.target?.turn, first.turn);
  return via(
    [
      { phase: "idle" },
      ...phases(work, "prepare", "pending"),
      { phase: "running", parallel },
      { phase: "running", parallel, lease: 2 },
      { phase: "running", correction: "stop", actor: 3, branch: 1 },
      { phase: "running", correction: "requested" },
      { phase: "paint", correction: "cancelled" },
      { phase: "delivered" },
    ],
    "Admit",
    "Advance",
    "Advance",
    "Isolate",
    "Restart",
    "Pin",
    "Stop",
    "Cancelled",
    "Advance",
  );
}

/** Cover delivery, lost acknowledgements and corrections against the active turn. */
export function controlPaths() {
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
    ...[1, 3].map((actor) =>
      via(
        [
          idle,
          ...phases(work, "prepare", "pending"),
          { phase: "running", correction: "stop", actor, branch: 1 },
          { phase: "running", correction: "requested" },
          { phase: "paint", correction: "cancelled" },
          { phase: "retired" },
        ],
        ...start,
        "Pin",
        "Stop",
        "Cancelled",
        "Advance",
      ),
    ),
    via([idle, ...phases(work, "prepare", "pending", "retire")], ...start, "LoseDestination"),
    correctionPath(),
    progressPath(),
    parallelPath(),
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
    const args =
      key === cloud
        ? {
            code: 'async () => cloudflare.request({"method":"POST","path":"/accounts/test/email/sending/send"})',
          }
        : { send: true, id: "test", to: ["one@example.org", "two@example.org"] };
    const proposal = operationRequest(op, scope, args, ids);
    assert.equal(proposal.risk, "communication");
    assert.ok(mayDecide(proposal, scope.owner));
    assert.ok(!mayDecide(proposal, scope.source));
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
        policy: reviewer(proposal.risk),
        approver: index < 2 ? "none" : "owner",
        receipt: index === 4 && result.status === "confirmed",
      })),
      "Evaluate",
      "Approve",
      "Dispatch",
      "Settle",
    );
  });
}
/** Compare the live operation, persisted approval and actual responder against the modeled effect. */
function approvalPaths() {
  const cases = [
    ["resend__send-email", "communication", "ask_requester"],
    ["resend__send-broadcast", "communication", "ask_requester"],
    ["discord__delete_channel", "destructive", "ask_second_organizer"],
    ["discord__bulk_delete_messages", "destructive", "ask_second_admin"],
    ["linear__DeleteIssue", "destructive", "ask_second_organizer"],
    ["linear__DeleteProject", "destructive", "ask_second_organizer"],
  ] as const;
  return cases.map(([key, effect, expected]) => {
    const op = remote.get(key);
    assert.ok(op);
    const facts = operationFacts(op, {});
    const decision = decide("organizer", facts.resource, facts.effect);
    if (expected === "ask_second_admin") assert.equal(decision, "deny");
    else assert.equal(decision, expected);
    assert.equal(decide("admin", facts.resource, facts.effect), expected);
    const note = approvalNote(facts.resource, facts.effect);
    assert.equal(
      note.trim(),
      expected === "ask_second_admin"
        ? "Requires a second admin."
        : expected === "ask_second_organizer"
          ? "Requires a second organizer."
          : "",
    );
    const proposal = operationRequest(op, scope, {}, ids);
    const owner = mayDecide(proposal, scope.owner);
    assert.notEqual(owner, mayDecide(proposal, scope.source));
    const ticket: Parameters<typeof reviewCard>[0] = {
      id: "a".repeat(64),
      expiresAt: ids.expiresAt,
      review: reviewer(proposal.risk),
      text: note + providerReview(op, {}, false),
    };
    const open = JSON.stringify(reviewCard(ticket).components);
    assert.ok(open.includes(ticket.id + ":approve") && open.includes(ticket.id + ":deny"));
    if (note) assert.ok(open.includes(note.trim()));
    const actor = owner ? scope.owner : scope.source;
    const resolved = closedCard(reviewCopy(ticket).action, { actor, decision: "approve" });
    assert.ok(JSON.stringify(resolved.components).includes("Approved by <@" + actor + ">"));
    assert.ok(!JSON.stringify(resolved.components).includes("custom_id"));
    return via(
      phases(action, "submit", "approve", "dispatch").map((state, i) => ({
        ...state,
        effect,
        risk: proposal.risk,
        policy: reviewer(proposal.risk),
        approver: i < 2 ? "none" : owner ? "owner" : "peer",
      })),
      "Evaluate",
      "Approve",
      "Dispatch",
    );
  });
}

/** A crash after Cancel must resume with the same denial and zero sends. */
function declinedBroadcast() {
  const op = remote.get("resend__send-broadcast");
  assert.ok(op);
  const { risk } = operationRequest(op, scope, { broadcastId: "draft" }, ids);
  const binding = { effect: "communication", risk, policy: reviewer(risk), sends: 0 };
  const denied = phases(action, "submit", "reject").map((state, index) => ({
    ...binding,
    ...state,
    approver: index === 2 ? "owner" : "none",
  }));
  const settled = denied.at(-1);
  assert.ok(settled);
  return via(
    [
      ...denied.slice(0, -1),
      ...phases(resume, "crash", "denied").map(({ phase }) => ({ ...settled, resume: phase })),
    ],
    "Evaluate",
    "Decline",
    "Crash",
    "Resume",
  );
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
  const execute = remote.get("cloudflare__execute");
  assert.ok(execute);
  for (const method of ["GET", "DELETE"]) {
    const code =
      "async () => cloudflare.request(" +
      JSON.stringify({ method, path: "/zones/test/dns_records" }) +
      ")";
    const { resource, effect } = operationFacts(execute, { code });
    assert.equal(decide("organizer", resource, effect), method === "GET" ? "allow" : "deny");
    assert.equal(decide("admin", resource, effect), method === "GET" ? "allow" : "ask_requester");
  }
  const edit = remote.get("cms__updateEvents");
  const bulk = remote.get("discord__bulk_delete_messages");
  assert.ok(edit && bulk);
  assert.equal(operationRequest(edit, scope, { id: "1", title: "update" }, ids).risk, "write");
  assert.equal(
    operationRequest(edit, scope, { id: "1", data: { send: true } }, ids).risk,
    "communication",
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

/** Match provider calls to the approval policy and the receipt used during recovery. */
export function effectPaths() {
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
    ...approvalPaths(),
    declinedBroadcast(),
  ];
}

function classify(text: string, label?: "decision") {
  const phase = observation(text, label) === "discard" ? "discarded" : "candidate";
  return via([{ phase: label ? "labeled" : "abstained" }, { phase }], "Classify");
}

/** Check which observations survive classification, source retirement and review. */
export function memoryPaths() {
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
export function routinePaths() {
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
