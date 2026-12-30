/** @fileoverview Replay paths through the SQL store to catch both missing and overly broad guards. */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic } from "better-result";
import { initialTransition, transition } from "xstate";
import { getShortestPaths } from "xstate/graph";

import { RoutineStore } from "../../lib/routine-store.ts";
import type { Occurrence } from "../../lib/routines.ts";
import { routine } from "./routine.ts";

const now = 1_800_000_000_000;
const job: Occurrence = {
  routineId: "unanswered-help",
  occurrenceId: "unanswered-help:111111111111111111:222222222222222222",
  destinationId: "111111111111111111",
  sourceId: "222222222222222222",
  speakerId: "333333333333333333",
  scheduledAt: now,
  expiresAt: now + 600_000,
  policyRevision: 1,
  policyHash: "a".repeat(64),
};
const receipt = "444444444444444444";
const migration = await Bun.file(
  join(import.meta.dir, "../../../../migrations/0005_routines.sql"),
).text();
const [scheduled] = initialTransition(routine);
const [eligible] = transition(routine, scheduled, { type: "DUE" });
const [claimed] = transition(routine, eligible, { type: "CLAIM" });
const phases = getShortestPaths(routine).map(({ state }) => state.value);
const paths = getShortestPaths(routine, { fromState: claimed });

async function replay(cleanup: DisposableStack, path: (typeof paths)[number]) {
  const client = cleanup.adopt(createClient({ url: "file::memory:" }), (db) => db.close());
  await client.executeMultiple(migration);
  const store = new RoutineStore(client, "555555555555555555");
  const phase = async () => (await store.read(job.occurrenceId))?.phase;
  expect(await store.schedule(job)).toBe(true);
  expect(await phase()).toBe(scheduled.value);
  expect(await store.due(now)).toEqual([job]);
  expect(await phase()).toBe(eligible.value);
  const claim = await store.claim(job, now);
  if (!claim) return panic("Expected a fresh claim");
  expect(await phase()).toBe(claimed.value);
  for (const { state } of path.steps.slice(1)) {
    if (state.value === "expired") await store.due(job.expiresAt);
    else expect(await store.advance(claim, state.value, now, receipt)).toBe(true);
    expect(await phase()).toBe(state.value);
  }
  return { store, claim, phase };
}

test("the routine graph exercises every phase reachable with a claim", () => {
  expect(phases).toHaveLength(12);
  expect(paths).toHaveLength(10);
});

for (const path of paths) {
  test(`SQL routine transitions from ${path.state.value} match the graph`, async () => {
    for (const type of phases) {
      using cleanup = new DisposableStack();
      const { store, claim, phase } = await replay(cleanup, path);
      const [next] = transition(routine, path.state, { type });
      const at = path.state.matches("expired") ? job.expiresAt : now;
      const allowed = path.state.can({ type });
      if (allowed) {
        const stale = { ...claim, policyHash: "b".repeat(64) };
        expect(await store.advance(stale, type, at, receipt), type).toBe(false);
      }
      const accepted = await store.advance(claim, type, at, receipt);
      expect(accepted, type).toBe(allowed);
      expect(await phase(), type).toBe(next.value);
    }
  });

  if (path.state.status === "done") continue;
  test(`a lost lease in ${path.state.value} permits only safe recovery`, async () => {
    using cleanup = new DisposableStack();
    const { store, claim, phase } = await replay(cleanup, path);
    const later = now + 60_001;
    await store.due(later);
    expect(await store.claim({ ...job, policyRevision: 2 }, later)).toBeUndefined();
    const successor = await store.claim(job, later);
    const [next] = transition(routine, path.state, { type: "RECOVER" });
    expect(Boolean(successor)).toBe(next.matches("claimed"));
    expect(await phase()).toBe(next.value);
    const retry = successor ? "investigating" : "completed";
    expect(await store.advance(claim, retry, later, receipt)).toBe(false);
    if (successor) {
      expect(await store.advance({ ...successor, policyRevision: 2 }, "investigating", later)).toBe(
        false,
      );
      expect(await store.advance(successor, "investigating", later)).toBe(true);
    }
  });
}
