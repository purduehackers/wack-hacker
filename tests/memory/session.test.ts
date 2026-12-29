/** @fileoverview Recheck evidence from earlier Eve turns before a summary or reply can reuse it. */
import { expect, test } from "bun:test";

import { emptySessionView, foldEvents, type Fact } from "eve/events";

import { answerMemory, memorySources } from "../../agent/lib/updates.ts";
import { advance, decode, type Running } from "../../gateway/work.ts";
import { memoryLimits } from "../../shared/memory.ts";
import { wireNull } from "../../shared/wire.ts";

function session(...groups: string[]) {
  const facts: Fact[] = groups.map((memory, index) => ({
    type: "turn.started",
    data: {
      turnId: String(index),
      metadata: { memory },
      cause: { deliveryId: "source-" + index },
      follows: wireNull,
    },
  }));
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

const first = { id: crypto.randomUUID(), revision: 1 };
const second = { id: crypto.randomUUID(), revision: 3 };

test("the answer retains every distinct revision, including evidence from a past turn", () => {
  const view = session(JSON.stringify([first]), JSON.stringify([first, second]), "[]");
  const memory = memorySources(view);
  expect(memory).toEqual([first, second]);
  const task: Running = {
    phase: "running",
    session: "s",
    turn: "3",
    at: Date.now(),
    parent: "100000000000000001",
    channel: "100000000000000002",
    thread: "100000000000000002",
    owner: "100000000000000003",
    source: "100000000000000004",
    organizer: true,
    memory: [second],
  };
  const reply = advance(task, { kind: "answer", text: "An earlier decision.", memory });
  expect(decode(JSON.stringify(reply)).data).toMatchObject({
    phase: "paint",
    memory: [first, second],
  });
});

test("conflicting revisions, corrupt data and over-budget sessions block reuse", () => {
  expect(memorySources(session("[]"))).toBeUndefined();
  expect(
    memorySources(session(JSON.stringify([first]), JSON.stringify([{ ...first, revision: 2 }]))),
  ).toEqual([]);
  expect(memorySources(session("invalid"))).toEqual([]);
  expect(answerMemory(session("invalid"))).toBe("unverified");
  const many = Array.from({ length: memoryLimits.items }, () => ({
    id: crypto.randomUUID(),
    revision: 0,
  }));
  expect(memorySources(session(JSON.stringify(many), JSON.stringify([first])))).toEqual([]);
});
