#!/usr/bin/env bun

/** @fileoverview Check database integrity, the applied migration and the columns the agent requires. */

import { createClient } from "@libsql/client";
import type { Client } from "@libsql/client";
import { Result } from "better-result";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { z } from "zod";

import { tursoEnv } from "../src/env/scripts.ts";
import { InvalidInput, messageOf } from "../src/errors.ts";
import { repositoryMigrations } from "./migrations.ts";

const requiredColumns = {
  action_audit: ["id", "at", "user_id", "tool", "decision"],
  agent_artifacts: ["id", "dispatch_id", "pathname"],
  buffer_operations: ["id", "operation", "input_hash", "status", "result", "created_at"],
  buffer_snapshots: ["id", "organization_id", "observed_at", "status", "data"],
  agent_workspaces: [
    "scope",
    "generation",
    "revision",
    "commit_id",
    "snapshot",
    "deleted",
    "updated_at",
    "receipt_count",
    "receipt_bytes",
    "terminal",
  ],
  agent_workspace_operations: [
    "scope",
    "generation",
    "operation_key",
    "owner",
    "fingerprint",
    "result",
    "created_at",
  ],
  scheduled_tasks: [
    "id",
    "owner_id",
    "channel_id",
    "action_type",
    "prompt",
    "status",
    "next_run_at",
    "available_at",
    "lease_token",
    "lease_expires_at",
    "attempt_count",
    "last_error",
  ],
  shopping_carts: ["id", "created_at", "updated_at"],
  welcome_milestones: ["session", "milestone", "at", "choices"],
  welcome_turns: ["id", "session", "at", "via", "input", "output", "choices"],
} as const;

function invalidDatabase(issue: string) {
  return new InvalidInput({ subject: "database", issues: [issue] });
}

async function verify(client: Client, latest: MigrationMeta) {
  const quickCheck = await client.execute("PRAGMA quick_check");
  if (quickCheck.rows.length !== 1 || quickCheck.rows[0]?.["quick_check"] !== "ok") {
    return Result.err(
      invalidDatabase(`PRAGMA quick_check failed: ${JSON.stringify(quickCheck.rows)}`),
    );
  }

  const ledger = await client.execute(
    "SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at ASC",
  );
  const latestRows = ledger.rows.filter(
    ({ created_at }) => Number(created_at) === latest.folderMillis,
  );
  if (
    latestRows.length !== 1 ||
    latestRows[0]?.["hash"] !== latest.hash ||
    ledger.rows.some(({ created_at }) => Number(created_at) > latest.folderMillis)
  ) {
    return Result.err(
      invalidDatabase(
        "database migration ledger does not end at the reviewed repository migration",
      ),
    );
  }

  for (const [table, required] of Object.entries(requiredColumns)) {
    const result = await client.execute(`PRAGMA table_info(${table})`);
    const names = z.array(z.string()).safeParse(result.rows.map((row) => row["name"]));
    if (!names.success)
      return Result.err(invalidDatabase("SQLite returned a malformed column name"));
    const actual = new Set(names.data);
    const missing = required.filter((column) => !actual.has(column));
    if (missing.length > 0)
      return Result.err(invalidDatabase(`${table} is missing columns: ${missing.join(", ")}`));
  }

  return Result.ok({
    ok: true,
    migrationCreatedAt: latest.folderMillis,
    migrationHash: latest.hash,
    ledgerEntries: ledger.rows.length,
    quickCheck: "ok",
  });
}

const migrations = repositoryMigrations();
if (migrations.isErr()) {
  console.error(migrations.error.message);
  process.exit(1);
}
const { url, authToken } = tursoEnv();
const check = await Result.tryPromise({
  try: async () => {
    const client = createClient(authToken === undefined ? { url } : { url, authToken });
    try {
      return await verify(client, migrations.value.latest);
    } finally {
      client.close();
    }
  },
  catch: (cause) => invalidDatabase(messageOf(cause)),
});
const result = check.isErr() ? check : check.value;
if (result.isErr()) {
  console.error(result.error.message);
  process.exitCode = 1;
} else {
  console.info(JSON.stringify(result.value));
}
