/** @fileoverview Verify workspace transactions against a private libSQL database. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { panic, Result } from "better-result";

import {
  operationIdentity,
  operationLimits,
  operationPayload,
  workspaceScope,
} from "../../agent/lib/sandbox/operation.ts";
import type { Snapshot } from "../../agent/lib/sandbox/snapshot.ts";
import { workspaceLimits, WorkspaceStore } from "../../agent/lib/sandbox/store.ts";

const scope = workspaceScope("session");
const seed: Snapshot = { version: 1, entries: [] };
const changed: Snapshot = {
  version: 1,
  entries: [{ kind: "directory", path: "/workspace/new", mode: 493, mtime: 100 }],
};
const output = { exitCode: 0, stdout: "📦", stderr: "" };
const clients: Client[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function call(id = "one", run = "owner", command = "mkdir new") {
  return operationPayload(
    operationIdentity({
      sessionId: "session",
      turnId: "turn",
      callId: id,
      toolName: "bash",
      workflowRunId: run,
    }),
    "run",
    [command],
  );
}

function checked<T, E>(result: Result<T, E>): T {
  if (Result.isError(result)) return panic("Test setup failed", result.error);
  return result.value;
}

async function fixture() {
  const client = createClient({ url: "file::memory:" });
  clients.push(client);
  const sql = await Bun.file(
    join(import.meta.dir, "../../../shared/migrations/0002_workspace_receipts.sql"),
  ).text();
  await client.executeMultiple(sql);
  const store = new WorkspaceStore(client);
  const opened = checked(await store.open(scope, seed));
  return { client, store, opened };
}

test("two starts agree on one generation and stale writes cannot replace committed files", async () => {
  const { store, opened } = await fixture();
  const [a, b] = await Promise.all([store.open("parallel", seed), store.open("parallel", changed)]);
  expect(checked(a)).toEqual(checked(b));
  const committed = checked(await store.commit(opened, changed));
  expect(checked(await store.reference(scope))).toEqual({
    scope,
    generation: opened.generation,
    revision: 1,
  });
  expect(await store.commit(opened, seed)).toMatchObject({ error: { reason: "stale" } });
  expect(await store.commitOperation(opened, seed, call(), output)).toMatchObject({
    error: { reason: "stale" },
  });
  expect(checked(await store.read(scope, opened.generation))).toEqual(committed);
});

test("concurrent repeated calls share a single transaction and the original result", async () => {
  const { store, opened } = await fixture();
  const outcomes = await Promise.all([
    store.commitOperation(opened, changed, call(), output),
    store.commitOperation(opened, changed, call(), output),
  ]);
  expect(outcomes.map(checked)).toEqual([output, output]);
  const current = checked(await store.read(scope, opened.generation));
  expect(current).toMatchObject({
    revision: 1,
    receiptCount: 1,
    receiptBytes: Buffer.byteLength(JSON.stringify(output)),
    snapshot: changed,
  });
  const laterOutput = { ...output, stdout: "later" };
  checked(await store.commitOperation(current, seed, call("later"), laterOutput));
  expect(checked(await store.commitOperation(opened, changed, call(), laterOutput))).toEqual(
    output,
  );
  expect(checked(await store.read(scope, opened.generation))).toMatchObject({
    revision: 2,
    snapshot: seed,
  });
  expect(await store.receipt(current, call("one", "duplicate"))).toMatchObject({
    error: { reason: "ambiguous" },
  });
  expect(await store.receipt(current, call("one", "owner", "different"))).toMatchObject({
    error: { reason: "conflict" },
  });
});

test("a failed receipt insert rolls back the snapshot, revision and accounting", async () => {
  const { store, opened, client } = await fixture();
  await client.execute(
    "CREATE TRIGGER refuse BEFORE INSERT ON agent_workspace_operations BEGIN SELECT RAISE(ABORT, 'busy'); END",
  );
  expect(await store.commitOperation(opened, changed, call(), output)).toMatchObject({
    error: { reason: "ambiguous" },
  });
  expect(checked(await store.read(scope, opened.generation))).toEqual(opened);
  expect(checked(await store.receipt(opened, call()))).toBeUndefined();
});

test.each([true, false])(
  "a lost response only confirms through the original receipt (offline = %s)",
  async (offline) => {
    const { client, store, opened } = await fixture();
    const fault = new WorkspaceStore({
      execute: (statement) => client.execute(offline ? "SELECT * FROM unavailable" : statement),
      batch: async (...args) => {
        await client.batch(...args);
        const after = checked(await store.read(scope, opened.generation));
        checked(await store.commit(after, seed));
        return [await client.execute("SELECT * FROM unavailable")];
      },
    });
    const result = await fault.commitOperation(opened, changed, call(), output);
    if (offline) expect(result).toMatchObject({ error: { reason: "ambiguous" } });
    else expect(checked(result)).toEqual(output);
    expect(checked(await store.commitOperation(opened, changed, call(), output))).toEqual(output);
    expect(checked(await store.read(scope, opened.generation))).toMatchObject({
      revision: 2,
      receiptCount: 1,
      snapshot: seed,
    });
  },
);

test.each([
  { count: operationLimits.count, bytes: 512 },
  { count: 1, bytes: operationLimits.bytes - Buffer.byteLength(JSON.stringify(output)) + 1 },
])(
  "workspaces at the limit preserve receipts and reject new operations %j",
  async ({ count, bytes }) => {
    const { client, store, opened } = await fixture();
    checked(await store.commitOperation(opened, changed, call(), output));
    await client.execute({
      sql: "UPDATE agent_workspaces SET receipt_count = ?, receipt_bytes = ?",
      args: [count, bytes],
    });
    const full = checked(await store.read(scope, opened.generation));
    expect(await store.commitOperation(full, seed, call("other"), output)).toMatchObject({
      error: { reason: "limit" },
    });
    expect(checked(await store.commitOperation(full, seed, call(), output))).toEqual(output);
    expect(checked(await store.read(scope, opened.generation))).toEqual(full);
  },
);

test("only terminal cleanup prevents a new generation, including cleanup without saved state", async () => {
  const { store, opened } = await fixture();
  checked(await store.commitOperation(opened, changed, call(), output));
  checked(await store.delete(scope, opened.generation));
  expect(checked(await store.receipt(opened, call()))).toBeUndefined();
  const next = checked(await store.open(scope, seed));
  expect(next.generation).not.toBe(opened.generation);
  checked(await store.delete(scope, opened.generation, true));
  expect(checked(await store.read(scope, next.generation))).toEqual(next);
  checked(await store.delete(scope, undefined, true));
  checked(await store.delete(scope, undefined, true));
  expect(await store.reference(scope)).toMatchObject({ error: { reason: "missing" } });
  expect(await store.open(scope, seed)).toMatchObject({ error: { reason: "stale" } });
});

test("admission caps active sessions without evicting old workspaces", async () => {
  const { store, opened } = await fixture();
  for (let i = 1; i < workspaceLimits.active; i++) checked(await store.open(String(i), seed));
  expect(await store.open("excess", seed)).toMatchObject({ error: { reason: "limit" } });
  expect(checked(await store.open(scope, changed))).toEqual(opened);
  checked(await store.delete(scope, opened.generation, true));
  expect(checked(await store.open("excess", seed)).scope).toBe("excess");
});
