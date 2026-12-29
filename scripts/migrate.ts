/** @fileoverview Rehearse locally by default. A remote upgrade requires the operator to name its target. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { type Client, createClient, type Transaction } from "@libsql/client";
import { Result } from "better-result";

import { database } from "../shared/database.ts";

const directory = join(import.meta.dir, "../migrations");
const workspace = "0002_workspace_receipts.sql";
const journal = `CREATE TABLE IF NOT EXISTS wack_migrations (
  name TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  applied_at INTEGER NOT NULL
)`;

async function scripts() {
  const files = [...new Bun.Glob("*.sql").scanSync(directory)].sort();
  assert.equal(files[0], workspace);
  return Promise.all(
    files.map(async (name, index) => {
      assert.ok(
        name.startsWith(String(index + 2).padStart(4, "0") + "_"),
        "Unexpected migration " + name,
      );
      const sql = await Bun.file(join(directory, name)).text();
      return { name, sql, digest: Bun.CryptoHasher.hash("sha256", sql, "hex") };
    }),
  );
}

/** The first pilot created its workspace table before the receipt columns existed. */
async function schema(db: Client | Transaction) {
  const [objects, columns] = await db.batch([
    "SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name <> 'agent_workspaces'",
    "PRAGMA table_info(agent_workspaces)",
  ]);
  assert.ok(objects && columns);
  return {
    definitions: new Map(objects.rows.map((row) => [row.name, row.sql])),
    workspace: columns.rows,
  };
}

/** Check existing tables too. IF NOT EXISTS can silently accept an incompatible table. */
async function reference(sql: string) {
  const db = createClient({ url: "file::memory:" });
  using _cleanup = { [Symbol.dispose]: () => db.close() };
  await db.executeMultiple(sql);
  return await schema(db);
}

/** Commit schema changes and their checksums together so a lost acknowledgement is safe to retry. */
export async function migrate(db: Client) {
  const plan = await scripts();
  const expected = await reference(plan.map((file) => file.sql).join("\n"));
  const tx = await db.transaction("write");
  using _cleanup = { [Symbol.dispose]: () => tx.close() };
  await tx.execute(journal);
  const history = await tx.execute("SELECT name, sha256 FROM wack_migrations ORDER BY name");
  for (const [index, row] of history.rows.entries()) {
    const file = plan[index];
    assert.ok(
      file && row.name === file.name && row.sha256 === file.digest,
      "Migration history differs from this checkout",
    );
  }

  const pending = plan.slice(history.rows.length);
  // A manual 0002 install predates the journal. Repeating its ALTER statements would fail.
  const adopted =
    !history.rows.length &&
    (
      await tx.execute(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'agent_workspace_operations'",
      )
    ).rows.length > 0;
  const changes = adopted ? pending.slice(1) : pending;
  if (changes.length) await tx.executeMultiple(changes.map((file) => file.sql).join("\n"));
  const actual = await schema(tx);
  for (const [name, sql] of expected.definitions) {
    assert.ok(
      actual.definitions.get(name) === sql,
      "Incompatible or missing schema for " + JSON.stringify(name),
    );
  }
  assert.deepEqual(
    actual.workspace,
    expected.workspace,
    "Incompatible or missing agent_workspaces",
  );
  if (pending.length)
    await tx.batch(
      pending.map((file) => ({
        sql: "INSERT INTO wack_migrations (name, sha256, applied_at) VALUES (?, ?, ?)",
        args: [file.name, file.digest, Date.now()],
      })),
    );
  await tx.commit();
  return { applied: changes.map((file) => file.name), adopted };
}

/** Compare the entire configured origin before opening a connection. Reject URL options such as tls=0. */
export function migrationTarget(args: string[], url: string | undefined) {
  if (!args.length) return "file::memory:";
  const [flag, hostname] = args;
  assert.ok(
    args.length === 2 && flag === "--remote" && hostname && /^[a-z0-9.-]+$/i.test(hostname),
    "Usage: bun run migrate [--remote <expected-hostname>]",
  );
  const origin = url?.replace(/\/$/, "");
  assert.ok(
    origin === "libsql://" + hostname || origin === "https://" + hostname,
    "TURSO_DATABASE_URL must match the expected secure database host",
  );
  return hostname;
}

async function main() {
  const target = migrationTarget(Bun.argv.slice(2), process.env.TURSO_DATABASE_URL);
  const db = target === "file::memory:" ? createClient({ url: target }) : database();
  assert.ok(db, "Check TURSO_DATABASE_URL and TURSO_AUTH_TOKEN");
  using _cleanup = { [Symbol.dispose]: () => db.close() };
  const { applied, adopted } = await migrate(db);
  console.log(target === "file::memory:" ? "Local in-memory rehearsal" : target);
  if (adopted) console.log("Adopted", workspace);
  console.log(applied.length ? "Applied " + applied.join(", ") : "Schema is current");
}

if (import.meta.main) {
  const result = await Result.tryPromise(main);
  if (Result.isError(result)) {
    const cause = result.error.cause;
    console.error(cause instanceof Error ? cause.message : "Migration failed");
    process.exitCode = 1;
  }
}
