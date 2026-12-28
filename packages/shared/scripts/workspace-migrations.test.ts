/** @fileoverview Exercise the same Drizzle timestamp cutoff as a live Turso migration. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { panic, Result } from "better-result";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";

import journal from "../migrations/meta/_journal.json" with { type: "json" };
import { agentWorkspaceOperations, agentWorkspaces } from "../src/db/schemas/agent-workspaces.ts";

const migrationsFolder = join(import.meta.dir, "../migrations");
let client: Client;
beforeEach(() => {
  client = createClient({ url: ":memory:" });
});
afterEach(() => client.close());

/** Main and the original pilot both used index 1, with different timestamps and tables. */
async function installPreviousSchema(source: "main" | "v1") {
  const created = await Result.tryPromise(() =>
    mkdtempDisposable(join(tmpdir(), "wack-workspace-db-")),
  );
  if (created.isErr()) panic("Cannot create a migration fixture directory", created.error);
  await using folder = created.value;
  const entries = journal.entries.slice(0, source === "v1" ? 1 : 2);
  for (const { tag } of entries) {
    await Bun.write(
      join(folder.path, tag + ".sql"),
      Bun.file(join(migrationsFolder, tag + ".sql")),
    );
  }
  if (source === "v1") {
    const tag = "0001_agent_workspaces";
    entries.push({ tag, when: 1_792_462_264_998, idx: 1, version: "6", breakpoints: true });
    await Bun.write(
      join(folder.path, tag + ".sql"),
      `
      CREATE TABLE agent_workspaces (
        scope text PRIMARY KEY NOT NULL, generation text NOT NULL,
        revision integer NOT NULL CHECK (revision >= 0), commit_id text NOT NULL,
        snapshot text NOT NULL CHECK (length(snapshot) <= 6291456),
        deleted integer DEFAULT 0 NOT NULL CHECK (deleted IN (0, 1)), updated_at integer NOT NULL
      );
    `,
    );
  }
  await Bun.write(join(folder.path, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  await migrate(drizzle(client), { migrationsFolder: folder.path });
}

const workspace = {
  scope: "thread",
  generation: "current",
  revision: 27,
  commitId: "saved",
  snapshot: '{"files":["resume.md"]}',
  updatedAt: 140,
};
const receipt = {
  scope: workspace.scope,
  generation: workspace.generation,
  operationKey: "f".repeat(64),
  owner: "b".repeat(64),
  fingerprint: "a".repeat(64),
  result: '{"stdout":"hello"}',
  createdAt: 147,
};

test("fresh databases enforce unique receipts, bounds and terminal fencing", async () => {
  const db = drizzle(client);
  await migrate(db, { migrationsFolder });
  await db.insert(agentWorkspaces).values(workspace);
  await db.insert(agentWorkspaceOperations).values(receipt);
  await expect(db.insert(agentWorkspaceOperations).values(receipt).run()).rejects.toThrow();
  for (const change of [{ receiptCount: 513 }, { receiptBytes: 16_777_217 }, { terminal: 1 }]) {
    await expect(db.update(agentWorkspaces).set(change).run()).rejects.toThrow();
  }
  await db.update(agentWorkspaces).set({ terminal: 1, deleted: 1 });
  await expect(db.update(agentWorkspaces).set({ deleted: 0 }).run()).rejects.toThrow();
});

test("upgrade keeps main's Buffer records and creates both workspace tables exactly once", async () => {
  await installPreviousSchema("main");
  await client.execute(
    "INSERT INTO buffer_operations VALUES ('saved','publish','hash','done','done','today')",
  );
  const db = drizzle(client);
  await migrate(db, { migrationsFolder });
  await db.insert(agentWorkspaces).values(workspace);
  await db.insert(agentWorkspaceOperations).values(receipt);
  await migrate(db, { migrationsFolder });
  expect(await db.select().from(agentWorkspaceOperations)).toEqual([receipt]);
  const saved = await client.execute("SELECT result FROM buffer_operations WHERE id='saved'");
  expect(saved.rows[0]?.["result"]).toBe("done");
  const ledger = await client.execute(
    "SELECT created_at FROM __drizzle_migrations ORDER BY created_at",
  );
  expect(ledger.rows.map((row) => row["created_at"])).toEqual(
    journal.entries.map((entry) => entry.when),
  );
});

test("pilot upgrades retain snapshot bytes, revisions and tombstones", async () => {
  await installPreviousSchema("v1");
  await client.execute({
    sql: "INSERT INTO agent_workspaces VALUES (?, ?, ?, ?, ?, 0, ?)",
    args: [
      workspace.scope,
      workspace.generation,
      workspace.revision,
      workspace.commitId,
      workspace.snapshot,
      workspace.updatedAt,
    ],
  });
  await client.execute("INSERT INTO agent_workspaces VALUES ('retired','old',3,'end','{}',1,1)");
  const db = drizzle(client);
  await migrate(db, { migrationsFolder });
  const rows = await db.select().from(agentWorkspaces).orderBy(agentWorkspaces.scope);
  expect(rows[0]).toMatchObject({ scope: "retired", deleted: 1 });
  expect(rows[1]).toEqual({
    ...workspace,
    deleted: 0,
    receiptCount: 0,
    receiptBytes: 0,
    terminal: 0,
  });
  expect(await db.select().from(agentWorkspaceOperations)).toEqual([]);
  expect((await client.execute("SELECT id FROM agent_artifacts")).rows).toEqual([]);
});
