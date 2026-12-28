/** @fileoverview Read the same migration sequence that Drizzle applies. */

import { join } from "node:path";

import { Result } from "better-result";
import { readMigrationFiles } from "drizzle-orm/migrator";

import { InvalidInput, messageOf } from "../src/errors.ts";

function invalidJournal(issue: string) {
  return new InvalidInput({ subject: "migration journal", issues: [issue] });
}

/**
 * Drizzle skips migrations at or before the latest timestamp in the database.
 * Sorting here would hide a new entry that production would skip.
 */
export function repositoryMigrations(migrationsFolder = join(import.meta.dir, "../migrations")) {
  const files = Result.try({
    try: () => readMigrationFiles({ migrationsFolder }),
    catch: (cause) => invalidJournal(messageOf(cause)),
  });
  if (Result.isError(files)) return files;
  const latest = files.value.at(-1);
  if (latest === undefined)
    return Result.err(invalidJournal("repository has no database migrations"));
  let previous = -1;
  for (const [index, migration] of files.value.entries()) {
    const timestamp = migration.folderMillis;
    if (!Number.isSafeInteger(timestamp) || timestamp <= previous) {
      return Result.err(
        invalidJournal(
          `entry ${index} needs an integer timestamp after ${previous}. Drizzle would skip this migration on an existing database.`,
        ),
      );
    }
    previous = timestamp;
  }
  return Result.ok({ entries: files.value, latest });
}
