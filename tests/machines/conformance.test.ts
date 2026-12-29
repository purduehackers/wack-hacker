/** @fileoverview Compare Eve response permutations with the durable work contract. */
import { expect, test } from "bun:test";

import { transition } from "xstate";
import type { z } from "zod";

import { advance, decode, type Ready, type Running } from "../../gateway/work.ts";
import { response } from "../../shared/wire.ts";
import { work } from "./work.ts";

const scope = {
  at: 100,
  source: "100000000000000001",
  parent: "100000000000000002",
  channel: "100000000000000003",
  owner: "100000000000000004",
  thread: "100000000000000003",
  organizer: false,
  objective: "Workshop planning",
};
const session = "synth";
const turn = "first";
const progress = { revision: 2, updatedAt: 100, changes: 1, blocked: false, milestones: [] };
const ready: Ready = { ...scope, phase: "ready" };
const queued: Running = { ...scope, phase: "running", session };
const live: Running = { ...queued, turn, accepted: 1, progress };

function replies() {
  const cases: z.output<typeof response>[] = [
    { kind: "lost" },
    { kind: "amended", revision: 2 },
    { kind: "audit", source: scope.source, effect: "announce" },
    { kind: "rejected" },
  ];
  for (const revision of [undefined, 1, 2, 3]) {
    const state = revision === undefined ? undefined : { ...progress, revision };
    cases.push({ kind: "answer", text: "Done", progress: state });
    for (const id of [session, "other"]) {
      for (const value of [undefined, turn, "second"]) {
        cases.push({ kind: "pending", session: id, turn: value, progress: state });
      }
    }
  }
  return cases;
}

for (const job of [ready, queued, live]) {
  test("Eve projection and restart agree from " + (job === queued ? "queued" : job.phase), () => {
    const context = job.phase === "running" ? job : {};
    const start = work.resolveState({ value: job.phase, context });
    const cases = replies();
    expect(cases).toHaveLength(32);
    for (const reply of cases) {
      expect(response.safeParse(reply).success).toBe(true);
      const event = { ...reply, type: reply.kind };
      const [expected] = transition(work, start, event);
      const actual = advance(job, reply);
      expect(expected.matches(actual.phase)).toBe(true);
      expect(actual).toMatchObject(scope);
      expect(decode(JSON.stringify(actual)).data).toEqual(actual);
      if (!start.can(event)) expect(actual).toEqual(job);
      if (actual.phase === "running") {
        expect(actual).toMatchObject({ session: expected.context.session });
        expect(actual.turn).toBe(expected.context.turn);
        expect(actual.accepted).toBe(job.phase === "running" ? job.accepted : undefined);
      }
      if (actual.phase === "running" || actual.phase === "paint")
        expect(actual.progress).toEqual(expected.context.progress);
      if (actual.phase === "paint" && reply.kind === "answer") expect(actual.text).toBe(reply.text);
    }
  });
}
