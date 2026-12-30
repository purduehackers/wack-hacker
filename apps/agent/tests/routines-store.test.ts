/** @fileoverview Reopen a disposable libSQL file at each side of the Discord submission boundary. */

import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createClient } from "@libsql/client";
import { panic } from "better-result";

import { RoutineStore } from "../lib/routine-store.ts";
import type { Occurrence } from "../lib/routines.ts";

const migration = await Bun.file(
  join(import.meta.dir, "../../../migrations/0005_routines.sql"),
).text();
const start = 1_800_000_000_000;
const bot = "444444444444444444";
const receipt = "555555555555555555";
const project: Occurrence = {
  routineId: "project-checkin",
  occurrenceId: "project-checkin:111111111111111111:2027-01-11",
  destinationId: "111111111111111111",
  scheduledAt: start,
  expiresAt: start + 900_000,
  policyRevision: 1,
  policyHash: "a".repeat(64),
};

async function fixture(cleanup: AsyncDisposableStack) {
  const url = pathToFileURL(join(tmpdir(), crypto.randomUUID() + ".db"));
  cleanup.defer(() => Bun.file(url).delete());
  const open = () => cleanup.adopt(createClient({ url: url.href }), (db) => db.close());
  const client = open();
  await client.executeMultiple(migration);
  return {
    store: new RoutineStore(client, bot),
    restart: () => new RoutineStore(open(), bot),
    other: new RoutineStore(client, "777777777777777777"),
  };
}

async function prepare(store: RoutineStore, job: Occurrence = project) {
  expect(await store.schedule(job)).toBe(true);
  expect(await store.due(start)).toEqual([job]);
  const claim = await store.claim(job, start);
  if (!claim) return panic("Missing routine claim");
  expect(await store.advance(claim, "investigating", start)).toBe(true);
  expect(await store.advance(claim, "prepared", start)).toBe(true);
  return claim;
}

test("a duplicate tick cannot replace its scope, and a different bot has an independent queue", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { store, restart, other } = await fixture(cleanup);
  const next = restart();
  expect(await store.schedule({ ...project, expiresAt: start })).toBe(false);
  expect(await store.schedule({ ...project, policyHash: "invalid" })).toBe(false);
  expect(await store.schedule(project)).toBe(true);
  expect(await next.schedule({ ...project, policyRevision: 2 })).toBe(false);
  expect(await next.schedule({ ...project, destinationId: receipt })).toBe(false);
  expect(await next.read(project.occurrenceId)).toMatchObject({ ...project, phase: "scheduled" });
  expect(await other.read(project.occurrenceId)).toBeUndefined();
  expect(await other.schedule(project)).toBe(true);
  expect(await other.due(project.expiresAt)).toEqual([]);
  expect((await other.read(project.occurrenceId))?.phase).toBe("expired");
  expect(await next.due(start - 1)).toEqual([]);
  expect(await next.claim(project, start)).toBeUndefined();
  expect(await next.due(start)).toEqual([project]);
  expect(await next.claim({ ...project, policyHash: "f".repeat(64) }, start)).toBeUndefined();
  const claims = await Promise.all([store.claim(project, start), next.claim(project, start)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await next.read(project.occurrenceId)).not.toHaveProperty("token");
});

test("a stale worker cannot submit after handoff, even if its clock lags", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { store, restart } = await fixture(cleanup);
  const first = await prepare(store);
  const next = restart();
  const later = start + 60_000;
  expect(await next.due(later - 1)).toEqual([]);
  expect(await next.due(later)).toEqual([project]);
  const current = await next.claim(project, later);
  if (!current) return panic("The new daemon did not recover the abandoned claim");
  expect(current.token).not.toBe(first.token);
  expect(await next.advance(current, "investigating", later)).toBe(true);
  expect(await next.advance(current, "prepared", later)).toBe(true);
  expect(await store.advance(first, "submitted", start + 500)).toBe(false);
  expect(await next.advance({ ...current, sourceId: receipt }, "submitted", later)).toBe(false);
  expect(await next.advance(current, "submitted", later)).toBe(true);
  expect(await next.advance(current, "completed", later)).toBe(false);
  expect(await next.advance(current, "completed", later, "sent")).toBe(false);
  expect(await next.advance(current, "completed", later, receipt)).toBe(true);
  expect(await store.schedule(project)).toBe(false);
  expect(await store.due(project.expiresAt)).toEqual([]);
  expect(await store.read(project.occurrenceId)).toMatchObject({
    phase: "completed",
    reason: receipt,
  });
});

test("submission without a receipt becomes unknown after restart and cannot be replayed", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { store, restart } = await fixture(cleanup);
  const claim = await prepare(store);
  expect(await store.advance(claim, "submitted", start)).toBe(true);
  const next = restart();
  expect(await next.due(start + 59_999)).toEqual([]);
  expect((await next.read(project.occurrenceId))?.phase).toBe("submitted");
  expect(await next.due(start + 60_000)).toEqual([]);
  expect((await next.read(project.occurrenceId))?.phase).toBe("unknown");
  expect(await next.claim(project, start + 61_000)).toBeUndefined();
  expect(await next.advance(claim, "submitted", start)).toBe(false);
  expect(await next.schedule(project)).toBe(false);
  expect(await next.due(project.expiresAt)).toEqual([]);
  expect((await next.read(project.occurrenceId))?.phase).toBe("unknown");
});

test("expiry fences the send, but preserves a receipt from a send before the deadline", async () => {
  await using cleanup = new AsyncDisposableStack();
  const { store, restart } = await fixture(cleanup);
  const short = { ...project, expiresAt: start + 5_000 };
  const expired = await prepare(store, short);
  const other = { ...short, occurrenceId: "second" };
  const ready = await prepare(store, other);
  expect(await store.advance(ready, "submitted", short.expiresAt - 1)).toBe(true);
  expect(await store.advance(expired, "submitted", short.expiresAt)).toBe(false);
  const next = restart();
  expect(await next.due(short.expiresAt)).toEqual([]);
  expect((await next.read(short.occurrenceId))?.phase).toBe("expired");
  expect(await next.advance(ready, "completed", short.expiresAt + 100, receipt)).toBe(true);
  expect((await next.read(other.occurrenceId))?.phase).toBe("completed");
});
