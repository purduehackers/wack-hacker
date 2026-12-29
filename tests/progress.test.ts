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

function replay(facts: Fact[]) {
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(1000 * line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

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
    milestones: [
      { activity: "workspace", state: "confirmed", at: 2000 },
      { activity: "workspace", state: "unknown", at: 4000 },
    ],
  });
  expect(changes(view, "other", task.turnId).entries).toHaveLength(0);
  expect(changes(view, "session", "other").entries).toHaveLength(0);
});
