/** @fileoverview A model answer or call completion alone cannot verify a provider write. */
import { expect, test } from "bun:test";

import {
  emptySessionView,
  foldEvents,
  type CallObservation,
  type Fact,
  type JsonValue,
} from "eve/events";

import { milestone, project } from "../agent/lib/progress.ts";
import { changes, updateKind } from "../agent/lib/updates.ts";
import { guildId } from "../shared/access.ts";
import { memoryLimits } from "../shared/memory.ts";
import { progress as schema } from "../shared/progress.ts";
import { wireNull } from "../shared/wire.ts";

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

test("only the two allowlisted public reads can confirm external lookups", () => {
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
  expect(milestone(completed("cms__findEvents", event)).state).toBe("confirmed");
  expect(milestone(completed("cms__findEvents", { ...event, published: false })).state).toBe(
    "unknown",
  );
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
