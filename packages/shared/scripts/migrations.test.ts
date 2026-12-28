import { expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { panic, Result } from "better-result";

import { repositoryMigrations } from "./migrations.ts";

async function journal(...timestamps: number[]) {
  const created = await Result.tryPromise(() => mkdtempDisposable(join(tmpdir(), "wack-journal-")));
  if (created.isErr()) panic("Cannot create a test migration directory", created.error);
  await using directory = created.value;
  const entries = timestamps.map((when, index) => ({ tag: String(index), when }));
  await Bun.write(join(directory.path, "meta/_journal.json"), JSON.stringify({ entries }));
  for (const entry of entries) {
    await Bun.write(join(directory.path, `${entry.tag}.sql`), "SELECT 1;");
  }
  return repositoryMigrations(directory.path);
}

test("Drizzle can apply every entry in chronological journal order", async () => {
  const migrations = await journal(100, 200, 300);
  expect(migrations).toMatchObject({ value: { latest: { folderMillis: 300 } } });
});

test("a later migration cannot hide an entry an existing database would skip", async () => {
  for (const skipped of [99, 100]) {
    const migrations = await journal(100, skipped, 300);
    expect(migrations).toMatchObject({ error: { message: expect.stringContaining("entry 1") } });
  }
});

test("an empty journal cannot pass database verification", async () => {
  const migrations = await journal();
  expect(migrations).toMatchObject({
    error: { message: expect.stringContaining("no database migrations") },
  });
});
