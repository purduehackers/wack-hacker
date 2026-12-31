/** @fileoverview A model answer or call completion alone cannot verify a provider write. */

import { expect, test } from "bun:test";

import {
  emptySessionView,
  foldEvents,
  type CallObservation,
  type Fact,
  type JsonValue,
} from "eve/events";

import { archiveEvent } from "../agent/lib/alexandria.ts";
import { milestone, project } from "../agent/lib/progress.ts";
import { receiptOutput } from "../agent/lib/receipt.ts";
import {
  changes,
  modelMessages,
  recapRequest,
  stepKind,
  updateKind,
} from "../agent/lib/updates.ts";
import { notice } from "../gateway/progress.ts";
import { workContext } from "../gateway/route.ts";
import { advance, decode } from "../gateway/work.ts";
import { guildId } from "../lib/access.ts";
import { memoryLimits } from "../lib/memory.ts";
import { progress as schema } from "../lib/progress.ts";
import { wireNull } from "../lib/wire.ts";
import { pilot } from "./policy-fixture.ts";

test("an interrupted tool batch keeps real results and reports gaps only in the prompt", () => {
  const write = { type: "tool-call", callId: "a", toolName: "write_file", input: {} } as const;
  const history = [
    {
      role: "assistant",
      content: [
        write,
        { ...write, callId: "b" },
        { ...write, callId: "c", providerExecuted: true },
      ],
    },
    {
      role: "tool",
      content: [{ type: "tool-result", callId: "a", toolName: write.toolName, output: "saved" }],
    },
    { role: "user", content: "make the file larger" },
    { role: "assistant", content: [{ ...write, callId: "d" }] },
  ] as const;
  const projected = modelMessages(history);
  expect(projected).toHaveLength(6);
  expect(projected.slice(0, 2)).toEqual(history.slice(0, 2));
  expect(projected[2]).toMatchObject({ role: "tool", content: [{ callId: "b", isError: true }] });
  expect(projected[3]).toEqual(history[2]);
  expect(projected.at(-1)).toMatchObject({
    role: "tool",
    content: [{ callId: "d", isError: true }],
  });
  expect(modelMessages(projected)).toEqual(projected);
});

const call = {
  name: "discord__list_events",
  label: "internal label",
  kind: "tool",
  callId: "private",
  startedAt: "2026-12-27T18:00:00.000Z",
} as const;

function completed(name: string, output: JsonValue): CallObservation {
  return { ...call, name, output, state: "completed", outcome: "completed" };
}

test("a planned call, a started call and a blocked attempt are distinct", () => {
  expect(milestone({ ...call, state: "requested" }).state).toBe("planned");
  expect(milestone({ ...call, state: "approval" }).state).toBe("planned");
  expect(milestone({ ...call, state: "running" }).state).toBe("started");
  expect(milestone({ ...call, state: "blocked" }).state).toBe("attempted");
});

test("only the two allowlisted MCP reads can confirm external lookups", () => {
  for (const name of ["cms__findEvents", "discord__list_events"]) {
    const observation = completed(name, { events: ["secret"] });
    expect(milestone(observation)).toEqual({
      activity: name === call.name ? "discord" : "cms",
      state: "confirmed",
      at: Date.parse(call.startedAt),
    });
    expect(milestone({ ...observation, state: "rejected", outcome: "rejected" }).state).toBe(
      "failed",
    );
    expect(milestone(completed(name, { isError: true })).state).toBe("failed");
    expect(milestone(completed(name, { error: "access denied" })).state).toBe("failed");
    expect(milestone(completed(name, { ok: false })).state).toBe("failed");
    expect(milestone(completed(name, wireNull)).state).toBe("unknown");
  }
  expect(milestone(completed("mail__send", { success: true })).state).toBe("unknown");
  expect(milestone({ ...call, state: "cancelled", outcome: "interrupted" }).state).toBe("unknown");
});

test("a workspace receipt uses the persisted schema and command exit status", () => {
  const receipt = { status: "completed", stdout: "secret", stderr: "", exitCode: 0 };
  expect(milestone(completed("bash", receipt)).state).toBe("confirmed");
  expect(milestone(completed("bash", { ...receipt, exitCode: 1 })).state).toBe("failed");
  expect(milestone(completed("write_file", { path: "hidden" })).state).toBe("unknown");
});

test("MCP failures returned as plain text cannot confirm a lookup", () => {
  for (const name of ["cms__findEvents", "discord__list_events"]) {
    expect(milestone(completed(name, "Access denied.")).state).toBe("unknown");
    expect(milestone(completed(name, { success: true })).state).toBe("unknown");
  }
  const item = { id: "100000000000000001", guild_id: guildId };
  expect(milestone(completed(call.name, { events: [item] })).state).toBe("confirmed");
  const event = {
    name: "Hack Night",
    slug: "hack-night",
    start: call.startedAt,
    eventType: "hack-night",
    published: true,
  };
  for (const name of ["cms__findEvents", "public_events"]) {
    expect(milestone(completed(name, event))).toEqual({
      activity: "cms",
      state: "confirmed",
      at: Date.parse(call.startedAt),
    });
    expect(milestone(completed(name, { ...event, published: false })).state).toBe("unknown");
    expect(milestone(completed(name, { error: "Couldn't verify" })).state).toBe("failed");
  }
  expect(milestone(completed("public_events", { events: ["secret"] })).state).toBe("unknown");
});

test("a public Discord lookup needs an exact listing or a verified empty result", () => {
  const id = "100000000000000009";
  const event = {
    id,
    guild_id: guildId,
    name: "Hack Night",
    scheduled_start_time: call.startedAt,
    source: "https://discord.com/events/" + guildId + "/" + id,
  };
  for (const listings of [[], [event]]) {
    expect(milestone(completed("discord_events", { events: listings }))).toMatchObject({
      activity: "discord",
      state: "confirmed",
    });
  }
  for (const invalid of [
    { ...event, source: "unrelated" },
    { ...event, description: "extra" },
  ])
    expect(milestone(completed("discord_events", { events: [invalid] })).state).toBe("unknown");
  expect(milestone(completed("discord_events", { error: "unavailable" })).state).toBe("failed");
});

test("only revalidated history evidence establishes a successful search", () => {
  const channel = "100000000000000001";
  const message = "100000000000000002";
  const evidence = {
    source: { channel, message, digest: "a".repeat(64) },
    author: "100000000000000003",
    text: "secret",
    sentAt: call.startedAt,
    url: "https://discord.com/channels/" + guildId + "/" + channel + "/" + message,
  };
  const receipt = { source: "Alexandria", evidence: [evidence] };
  const direct = completed("discord__search_messages", receipt);
  expect(milestone(direct).state).toBe("unknown");
  const seen = replay([
    {
      type: "data.emitted",
      data: { kind: archiveEvent, value: { callId: direct.callId, sources: [evidence.source] } },
    },
  ]);
  expect(milestone(direct, seen)).toMatchObject({ activity: "history", state: "confirmed" });
  expect(milestone({ ...direct, callId: "another" }, seen).state).toBe("unknown");
  expect(milestone(completed("search_history", receipt))).toEqual({
    activity: "history",
    state: "confirmed",
    at: Date.parse(call.startedAt),
  });
  expect(milestone(completed("search_history", { ...receipt, evidence: [] })).state).toBe(
    "unknown",
  );
  expect(milestone(completed("search_history", { error: "secret" })).state).toBe("failed");
});

test("an empty search and Exa's two text formats produce accurate progress", () => {
  const search = completed("discord__search_messages", { messages: [] });
  const view = replay([
    {
      type: "data.emitted",
      data: { kind: archiveEvent, value: { callId: search.callId, sources: [] } },
    },
  ]);
  expect(milestone(search, view).state).toBe("attempted");
  expect(milestone({ ...search, output: { isError: true } }, view).state).toBe("failed");
  const web = "exa__web_search_exa";
  const page = "exa__web_fetch_exa";
  for (const [name, header] of [
    [web, "Title: Study guide"],
    [page, "# Study guide"],
  ] as const) {
    const text = header + "\nURL: https://example.org/study\n\nSample problems";
    expect(milestone(completed(name, text)).state).toBe("confirmed");
    for (const invalid of [
      "Failed to open https://example.org",
      header + "\nURL: https://example.org\n",
      header + "\nURL: javascript:alert(1)\nText",
      header + "\nURL: https://secret@example.org\nText",
    ])
      expect(milestone(completed(name, invalid)).state).toBe("attempted");
  }
});

test("a recap offers new evidence after a restart, even from the same source", () => {
  const ready = {
    ...pilot,
    phase: "ready" as const,
    channel: pilot.thread,
    recap: true as const,
    source: "100000000000000007",
    at: 0,
    objective: "Summarize this thread",
  };
  const progress = {
    revision: 1,
    updatedAt: 12_000,
    phase: "running" as const,
    changes: 0,
    blocked: false,
    milestones: [{ activity: "history" as const, state: "confirmed" as const, at: 12_000 }],
  };
  expect(notice(ready, undefined).kind).toBe("quiet");
  const accepted = advance(ready, { kind: "pending", session: "session" });
  if (accepted.phase !== "running") return expect.unreachable("Missing admission");
  const initial = notice(accepted, undefined);
  if (initial.kind !== "announce") return expect.unreachable("Missing acknowledgement");
  const job = advance(
    { ...accepted, notices: { at: 0 } },
    { kind: "pending", session: "session", turn: "turn", progress },
  );
  if (job.phase !== "running") return expect.unreachable("Missing turn");
  const first = notice(job, undefined);
  if (first.kind !== "consider") return expect.unreachable("Missing history update");
  expect(first.text).toBe("I checked past Discord messages.");
  const resumed = decode(JSON.stringify({ ...job, notices: { at: 0, sent: ["history"] } })).data;
  if (resumed?.phase !== "running") return expect.unreachable("Missing saved turn");
  expect(notice(resumed, resumed.progress).kind).toBe("quiet");
  const staged = { ...progress, artifacts: [{ name: "private.pdf", size: 100 }] };
  const files = notice({ ...resumed, progress: staged }, resumed.progress);
  expect(files).toMatchObject({ kind: "consider", text: "I've got the PDF ready to attach." });
  expect(JSON.stringify(files)).not.toContain("private");
  expect(notice({ ...resumed, progress: staged }, staged).kind).toBe("quiet");
  for (const activity of ["web", "history"] as const) {
    const snapshot = {
      ...progress,
      milestones: [{ activity, state: "confirmed" as const, at: 12_001 }],
    };
    expect(notice({ ...resumed, progress: snapshot }, resumed.progress)).toMatchObject({
      kind: "consider",
      context: { previous: first.text },
    });
  }
  for (const [activity, state] of [
    ["history", "started"],
    ["history", "failed"],
    ["web", "attempted"],
  ] as const) {
    const snapshot = { ...progress, milestones: [{ activity, state, at: 70_000 }] };
    expect(notice({ ...resumed, progress: snapshot }, resumed.progress).kind).toBe("quiet");
  }
});

test("elapsed time, retries and internal work cannot trigger a progress reply", () => {
  const job = {
    ...pilot,
    phase: "running" as const,
    channel: pilot.thread,
    source: "100000000000000007",
    at: 0,
    objective: "Check listings",
    notices: { at: 0 },
    turn: "t",
    session: "s",
  };
  const snapshot = {
    phase: "running" as const,
    blocked: false,
    revision: 1,
    changes: 0,
    updatedAt: 12_000,
  };
  for (const [activity, state] of [
    ["web", "attempted"],
    ["history", "failed"],
    ["workspace", "confirmed"],
    ["native", "failed"],
    ["history", "started"],
  ] as const) {
    const progress = { ...snapshot, milestones: [{ activity, state, at: 12_000 }] };
    expect(notice({ ...job, progress }, undefined).kind).toBe("quiet");
  }
  for (let poll = 1; poll <= 12; poll += 1) {
    const now = poll * 30_000;
    const progress = { ...snapshot, updatedAt: now, milestones: [] };
    expect(notice({ ...job, progress }, undefined).kind).toBe("quiet");
    expect(notice({ ...job, progress, recap: true }, undefined).kind).toBe("quiet");
  }
});

test("a proposal and an approved action each require their own committed receipt", () => {
  const proposal = { status: "proposed", id: crypto.randomUUID(), revision: 0 };
  const action = { status: "confirmed", providerReceipt: "secret" };
  expect(milestone(completed("remember", proposal))).toEqual({
    activity: "memory",
    state: "confirmed",
    at: Date.parse(call.startedAt),
  });
  expect(milestone(completed("review_memory", action))).toEqual({
    activity: "action",
    state: "confirmed",
    at: Date.parse(call.startedAt),
  });
  expect(milestone(completed("remember", action)).state).toBe("unknown");
  expect(milestone(completed("remember", { status: "unavailable" })).state).toBe("failed");
  expect(milestone(completed("mail__send", action)).state).toBe("unknown");
  for (const output of [
    proposal,
    { status: "authorized" },
    { status: "unknown" },
    { status: "confirmed", providerReceipt: "" },
  ])
    expect(milestone(completed("review_memory", output)).state).toBe("unknown");
  expect(milestone(completed("review_memory", { status: "failed" })).state).toBe("failed");
  const error = { code: "timeout", message: "secret" };
  expect(milestone({ ...call, name: "review_memory", state: "failed", error }).state).toBe(
    "unknown",
  );
});

test("only the persisted result can prove the mutation after Eve projects its status", () => {
  for (const [name, providerReceipt] of [
    ["organizer_action", "discord:message:100000000000000123"],
    ["reminder", "af".repeat(16) + ":4"],
    ["review_memory", "af".repeat(32)],
  ] as const) {
    const output = { status: "confirmed", providerReceipt };
    const projected = receiptOutput(output);
    expect(projected).toEqual({ type: "json", value: { status: "confirmed" } });
    expect(milestone(completed(name, output)).state).toBe("confirmed");
    expect(milestone(completed(name, projected.value)).state).toBe("unknown");
  }
  expect(receiptOutput({ status: "failed" }).value.status).toBe("failed");
  expect(receiptOutput({ status: "unknown" }).value.status).toBe("unknown");
  expect(receiptOutput({ status: "confirmed" }).value.status).toBe("unknown");
});

test("listing pending memory references can only confirm a read", () => {
  const ref = { id: crypto.randomUUID(), revision: 3 };
  const item = { ...ref, kind: "decision" };
  const pending = { status: "pending", candidates: [item] };
  const list = (output: JsonValue) =>
    milestone({ ...completed("review_memory", output), input: {} });
  const read = list(pending);
  expect(read).toEqual({
    activity: "memory",
    lookup: true,
    state: "confirmed",
    at: Date.parse(call.startedAt),
  });
  expect(list({ status: "pending", candidates: [] }).state).toBe("confirmed");
  expect(list({ status: "failed" }).state).toBe("failed");
  expect(milestone({ ...completed("review_memory", pending), input: ref }).state).toBe("unknown");
  expect(milestone(completed("remember", pending)).state).toBe("unknown");
  for (const output of [
    { status: "proposed", ...ref },
    { status: "confirmed", providerReceipt: "secret" },
    { status: "pending" },
    { status: "pending", candidates: [ref] },
    { status: "pending", candidates: [{ ...item, content: "secret" }] },
    { status: "pending", candidates: [{ ...item, kind: "admin" }] },
    { status: "pending", candidates: [{ ...item, revision: -1 }] },
    { status: "pending", candidates: Array.from({ length: memoryLimits.items + 1 }, () => item) },
  ])
    expect(list(output).state).toBe("unknown");
});

test("native replay can confirm an exit code without recovering command output", () => {
  const command = { status: "completed", exitCode: 0, stdout: "secret", stderr: "" };
  const prior = { status: "recorded", exitCode: 0 };
  for (const output of [command, prior]) {
    expect(milestone(completed("native", output))).toEqual({
      activity: "native",
      state: "confirmed",
      at: Date.parse(call.startedAt),
    });
    expect(milestone(completed("native", { ...output, exitCode: 1 })).state).toBe("failed");
  }
  expect(milestone(completed("bash", prior)).state).toBe("unknown");
  expect(milestone(completed("native", { status: "recorded" })).state).toBe("unknown");
  expect(milestone(completed("native", { status: "unknown" })).state).toBe("unknown");
});

function replay(facts: Fact[]) {
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(1000 * line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

test("the sixth recap pass must answer and does not inherit a prior turn's budget", () => {
  const request = { messages: [], instructions: [], tools: {}, toolChoice: "auto" as const };
  const entries: Fact[] = [];
  const turnId = "summary";
  entries.push({
    type: "turn.started",
    data: { turnId, cause: { deliveryId: "msg" }, follows: wireNull },
  });
  for (let i = 0; i < 5; i++) {
    expect(recapRequest(request, replay(entries), turnId).toolChoice).toBe("auto");
    const runId = "pass-" + i;
    entries.push(
      { type: "model.requested", data: { runId, owner: { turnId } } },
      { type: "model.started", data: { runId, modelId: "model", attempt: 0 } },
      { type: "model.settled", data: { runId, outcome: "completed" } },
    );
  }
  const view = replay(entries);
  expect(recapRequest(request, view, turnId)).toMatchObject({ tools: {}, toolChoice: "none" });
  expect(recapRequest(request, view, "next").toolChoice).toBe("auto");
});

test("only open interactions on the current turn pause progress", () => {
  const task = { turnId: "target", status: "running" } as const;
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: { turnId: task.turnId, cause: { deliveryId: "source" }, follows: wireNull },
    },
    {
      type: "interaction.opened",
      data: {
        interactionId: "private",
        subject: { turnId: task.turnId },
        request: { kind: "question", prompt: "secret" },
      },
    },
  ];
  const view = replay(facts);
  const updates = changes(view, "session", task.turnId);
  const waiting = project(view, task, updates);
  expect(waiting.phase).toBe("waiting-for-input");
  expect(waiting.blocked).toBe(true);
  expect(schema.safeParse(waiting).success).toBe(true);
  expect(JSON.stringify(waiting)).not.toMatch(/secret|private|target/u);
  expect(project(view, { ...task, turnId: "another" }, updates).phase).toBe("running");
  const settled = replay([
    ...facts,
    { type: "interaction.settled", data: { interactionId: "private", outcome: "accepted" } },
  ]);
  expect(project(settled, task, updates).phase).toBe("running");
  for (const outcome of ["completed", "cancelled", "failed"] as const) {
    const ended = project(view, { ...task, status: "settled", outcome }, updates);
    expect(ended.phase).toBe(outcome);
    expect(ended.blocked).toBe(false);
  }
});

test("an owner change after a confirmed write preserves both that receipt and an ambiguous result", () => {
  const task = { turnId: "target", status: "running" } as const;
  const owner = "100000000000000001";
  const op = {
    action: "amend",
    revision: 0,
    session: "session",
    turn: task.turnId,
    source: "100000000000000002",
    correction: "100000000000000003",
    parent: "100000000000000004",
    thread: "100000000000000005",
    actor: owner,
    owner,
    organizer: true,
    text: "Use a different filename.",
  };
  const change = { type: "data.emitted", data: { kind: updateKind, value: op } } as const;
  const ownerTurn = { turnId: task.turnId };
  const view = replay([
    {
      type: "turn.started",
      data: { ...ownerTurn, cause: { deliveryId: "source" }, follows: wireNull },
    },
    {
      type: "call.requested",
      data: { callId: "one", owner: ownerTurn, capability: { kind: "tool", name: "write_file" } },
    },
    {
      type: "call.settled",
      data: {
        callId: "one",
        outcome: "completed",
        output: { path: "secret", sha256: "a".repeat(64), existed: false },
      },
    },
    {
      type: "call.requested",
      data: { callId: "two", owner: ownerTurn, capability: { kind: "tool", name: "write_file" } },
    },
    { type: "call.settled", data: { callId: "two", outcome: "interrupted" } },
    {
      type: "interaction.opened",
      data: {
        interactionId: "private",
        subject: ownerTurn,
        request: { kind: "approval", prompt: "secret" },
      },
    },
    change,
    change,
  ]);
  const updates = changes(view, "session", task.turnId);
  const progress = project(view, task, updates);
  expect(progress).toEqual({
    revision: 8,
    updatedAt: 6000,
    changes: 1,
    changeState: "recorded",
    blocked: true,
    phase: "waiting-for-approval",
    milestones: [
      { activity: "workspace", state: "confirmed", at: 2000 },
      { activity: "workspace", state: "unknown", at: 4000 },
    ],
  });
  expect(changes(view, "other", task.turnId).entries).toHaveLength(0);
  expect(changes(view, "session", "other").entries).toHaveLength(0);
});

const binding = {
  session: "session",
  turn: "turn",
  owner: "100000000000000001",
  source: "100000000000000002",
  correction: "100000000000000003",
  revision: 0,
};
const update = {
  ...binding,
  actor: binding.owner,
  action: "amend",
  parent: "100000000000000004",
  thread: "100000000000000005",
  organizer: true,
  text: "Only last year.",
};
const runId = "run";
const receipt = { ...binding, run: runId };
const started: Fact[] = [
  {
    type: "turn.started",
    data: { turnId: binding.turn, cause: { deliveryId: "source" }, follows: wireNull },
  },
  { type: "data.emitted", data: { kind: updateKind, value: update } },
  { type: "model.requested", data: { runId, owner: { turnId: binding.turn } } },
  { type: "model.started", data: { runId, modelId: "model", attempt: 0 } },
];
const settled = { type: "model.settled", data: { runId, outcome: "completed" } } as const;

function included(value: JsonValue): Fact {
  return { type: "data.emitted", data: { kind: stepKind, value, id: runId } };
}

function revisionStatus(tail: Fact[], done = false) {
  const view = replay([...started, ...tail]);
  const task = { turnId: binding.turn, status: done ? "settled" : "running" } as const;
  const result = project(view, task, changes(view, binding.session, binding.turn));
  expect(schema.safeParse(result).success).toBe(true);
  expect(JSON.stringify(result)).not.toContain(binding.source);
  return result.changeState;
}

test("a change is applied only when the bound model step completes", () => {
  expect(revisionStatus([])).toBe("recorded");
  expect(revisionStatus([included(receipt)])).toBe("recorded");
  expect(revisionStatus([settled])).toBe("recorded");
  expect(revisionStatus([settled], true)).toBe("no-remaining-step");
  expect(revisionStatus([included(receipt), settled])).toBe("applied");
  expect(revisionStatus([included(receipt), settled], true)).toBe("applied");
  for (const outcome of ["failed", "abandoned", "interrupted"] as const) {
    const failed: Fact = { type: "model.settled", data: { runId, outcome } };
    expect(revisionStatus([included(receipt), failed], true)).toBe("no-remaining-step");
  }
});

test("a stale, replaced or mismatched receipt cannot confirm a different correction", () => {
  for (const mismatch of [
    { session: "old" },
    { owner: update.parent },
    { turn: "old" },
    { source: update.parent },
    { correction: update.parent },
    { revision: 1 },
    { run: "old" },
  ])
    expect(revisionStatus([included({ ...receipt, ...mismatch }), settled])).toBe("recorded");
  expect(revisionStatus([included(receipt), included({}), settled])).toBe("recorded");
  const next = { ...update, revision: 1, correction: "100000000000000006" };
  const later: Fact = { type: "data.emitted", data: { kind: updateKind, value: next } };
  expect(revisionStatus([included(receipt), later, settled])).toBe("recorded");
  expect(revisionStatus([included(receipt), later, settled], true)).toBe("no-remaining-step");
});

test("only the current owner receives confirmed work, pending approval and staged file summaries", () => {
  const task = { turnId: "target", status: "running" } as const;
  const owner = { turnId: task.turnId };
  const attachment = {
    name: "report.png",
    size: 27,
    description: "private description",
    workspace: false,
    id: "a".repeat(64),
    group: "b".repeat(64),
    fingerprint: "c".repeat(64),
  };
  const view = replay([
    {
      type: "turn.started",
      data: { ...owner, cause: { deliveryId: "source" }, follows: wireNull },
    },
    {
      type: "call.requested",
      data: { callId: "one", owner, capability: { kind: "tool", name: "render_chart" } },
    },
    {
      type: "call.settled",
      data: {
        callId: "one",
        outcome: "completed",
        output: { status: "staged", files: [attachment] },
      },
    },
    {
      type: "call.requested",
      data: { callId: "two", owner, capability: { kind: "tool", name: "bash" } },
    },
    {
      type: "call.settled",
      data: {
        callId: "two",
        outcome: "completed",
        output: { status: "completed", exitCode: 0, stdout: "private stdout", stderr: "" },
      },
    },
    {
      type: "call.requested",
      data: { callId: "three", owner, capability: { kind: "tool", name: "native" } },
    },
    { type: "call.settled", data: { callId: "three", outcome: "interrupted" } },
    {
      type: "interaction.opened",
      data: {
        interactionId: "private",
        subject: owner,
        request: { kind: "approval", prompt: "secret" },
      },
    },
  ]);
  const progress = schema.parse(project(view, task, changes(view, "session", task.turnId)));
  const active = { ...pilot, objective: "Chart the numbers", progress };
  expect(workContext(active, pilot)).toEqual({
    work: {
      objective: active.objective,
      phase: "waiting-for-approval",
      pendingApproval: true,
      completed: ["workspace"],
      artifacts: [{ name: attachment.name, size: attachment.size }],
    },
  });
  for (const change of [
    { organizer: false },
    { parent: pilot.thread },
    { thread: pilot.parent },
    { owner: pilot.thread },
  ])
    expect(workContext(active, { ...pilot, ...change })).toEqual({});
  expect(JSON.stringify(progress)).not.toContain("private");
  expect(JSON.stringify(progress)).not.toContain(attachment.id);
});
