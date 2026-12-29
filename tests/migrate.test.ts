/** @fileoverview Only disposable libSQL databases take part in migration tests. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import { type Client, createClient } from "@libsql/client";

import { migrate, migrationTarget } from "../scripts/migrate.ts";

const migrations = [
  "0002_workspace_receipts.sql",
  "0003_memory.sql",
  "0004_operations.sql",
  "0005_routines.sql",
  "0006_native.sql",
  "0007_native_lifecycle.sql",
  "0008_effects.sql",
  "0009_memory.sql",
  "0010_routines.sql",
  "0011_reminders.sql",
  "0012_artifacts.sql",
  "0013_providers.sql",
  "0014_media.sql",
];
const clients: Client[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

function fixture() {
  const client = createClient({ url: "file::memory:" });
  clients.push(client);
  return client;
}

async function tables(client: Client) {
  const result = await client.execute(
    "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
  );
  return result.rows.map((row) => row.name);
}

test("an empty database upgrades once and a retry preserves the original journal", async () => {
  const db = fixture();
  expect(await migrate(db)).toEqual({ applied: migrations, adopted: false });
  expect(await tables(db)).toEqual([
    "action_records",
    "agent_artifacts",
    "agent_workspace_operations",
    "agent_workspaces",
    "buffer_operations",
    "buffer_snapshots",
    "discord_artifacts",
    "memories",
    "memory_deadlines",
    "memory_dream_queue",
    "memory_evidence",
    "memory_reviews",
    "native_computers",
    "native_operations",
    "reminder_versions",
    "routine_occurrences",
    "routine_provider_checks",
    "shopping_cart_items",
    "shopping_carts",
    "wack_migrations",
  ]);
  const query = "SELECT * FROM wack_migrations ORDER BY name";
  const journal = (await db.execute(query)).rows;
  expect(journal.map((row) => row.name)).toEqual(migrations);
  expect(await migrate(db)).toEqual({ applied: [], adopted: false });
  expect((await db.execute(query)).rows).toEqual(journal);
});

test("an existing pilot keeps its files, revision and operation receipts when 0002 is adopted", async () => {
  const db = fixture();
  const path = join(import.meta.dir, "../migrations/0002_workspace_receipts.sql");
  await db.executeMultiple(await Bun.file(path).text());
  await db.execute(`INSERT INTO agent_workspaces (scope, generation, revision, commit_id, snapshot, updated_at, receipt_count, receipt_bytes)
    VALUES ('session', 'generation', 8, 'commit', 'existing files', 20, 1, 2)`);
  await db.execute({
    sql: "INSERT INTO agent_workspace_operations VALUES ('session', 'generation', ?, ?, ?, '{}', 20)",
    args: ["a".repeat(64), "b".repeat(64), "c".repeat(64)],
  });
  const queries = ["SELECT * FROM agent_workspaces", "SELECT * FROM agent_workspace_operations"];
  const before = (await db.batch(queries)).map((result) => result.rows);
  expect(await migrate(db)).toEqual({ applied: migrations.slice(1), adopted: true });
  expect(await migrate(db)).toEqual({ applied: [], adopted: false });
  expect((await db.batch(queries)).map((result) => result.rows)).toEqual(before);
});

test("a pre-receipts pilot keeps the existing workspace when the receipt columns are added", async () => {
  const db = fixture();
  await db.executeMultiple(`CREATE TABLE agent_workspaces (
    scope TEXT PRIMARY KEY NOT NULL, generation TEXT NOT NULL, revision INTEGER NOT NULL,
    commit_id TEXT NOT NULL, snapshot TEXT NOT NULL, deleted INTEGER DEFAULT 0 NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO agent_workspaces VALUES ('session', 'generation', 4, 'commit', 'snapshot', 0, 20);`);
  expect(await migrate(db)).toEqual({ applied: migrations, adopted: false });
  expect((await db.execute("SELECT * FROM agent_workspaces")).rows[0]).toMatchObject({
    snapshot: "snapshot",
    revision: 4,
    receipt_count: 0,
    receipt_bytes: 0,
    terminal: 0,
  });
});

test("partial manual installs fail without adopting or changing the schema", async () => {
  const db = fixture();
  await db.execute("CREATE TABLE agent_workspace_operations (scope TEXT)");
  await expect(migrate(db)).rejects.toThrow("agent_workspace_operations");
  expect(await tables(db)).toEqual(["agent_workspace_operations"]);
});

test("an incompatible last migration rolls back earlier DDL and journal entries", async () => {
  const db = fixture();
  await db.execute("CREATE TABLE native_operations (state TEXT, workspace TEXT, effect_key TEXT)");
  await expect(migrate(db)).rejects.toThrow("native_operations");
  expect(await tables(db)).toEqual(["native_operations"]);
  await db.execute("DROP TABLE native_operations");
  expect(await migrate(db)).toEqual({ applied: migrations, adopted: false });
});

test("a failed journal update rolls back the new schema and a retry applies only the missing version", async () => {
  const db = fixture();
  await migrate(db);
  await db.executeMultiple(`DROP TABLE native_operations;
    DROP TABLE native_computers;
    DELETE FROM wack_migrations WHERE name >= '0006_native.sql';
    CREATE TRIGGER interrupt BEFORE INSERT ON wack_migrations
      BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END;`);
  await expect(migrate(db)).rejects.toThrow("journal unavailable");
  expect(await tables(db)).not.toContain("native_operations");
  await db.execute("DROP TRIGGER interrupt");
  expect(await migrate(db)).toEqual({ applied: migrations.slice(4), adopted: false });
  expect(await migrate(db)).toEqual({ applied: [], adopted: false });
});

test("changed history or missing indexes cannot be mistaken for an up-to-date schema", async () => {
  const db = fixture();
  await migrate(db);
  await db.execute("DROP INDEX native_writer");
  await expect(migrate(db)).rejects.toThrow("native_writer");
  await db.execute("UPDATE wack_migrations SET sha256 = lower(hex(randomblob(32)))");
  await expect(migrate(db)).rejects.toThrow("history");
});

test("the CLI ignores credentials by default and requires an explicit secure origin match", () => {
  const origin = "libsql://pilot.invalid";
  const args = ["--remote", "pilot.invalid"];
  expect(migrationTarget([], origin)).toBe("file::memory:");
  expect(migrationTarget(args, origin)).toBe("pilot.invalid");
  expect(migrationTarget(args, "https://pilot.invalid/")).toBe("pilot.invalid");
  for (const flags of [["--remote"], ["pilot.invalid"], [...args, "extra"], ["--remote", origin]]) {
    expect(() => migrationTarget(flags, origin)).toThrow("Usage");
  }
  for (const url of [
    undefined,
    "libsql://other.invalid",
    "http://pilot.invalid",
    origin + "?tls=0",
    origin + ".other.invalid",
  ]) {
    expect(() => migrationTarget(args, url)).toThrow("TURSO_DATABASE_URL");
  }
});
