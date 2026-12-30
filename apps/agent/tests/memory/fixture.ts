/** @fileoverview Local libSQL and scoped test policies keep all memory tests offline. */

import { afterEach } from "bun:test";
import { join } from "node:path";

import { type Client, createClient } from "@libsql/client";

import type { Subject } from "../../lib/wire.ts";

const clients: Client[] = [];
const reset: (() => void)[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const restore of reset.splice(0).reverse()) restore();
});

/** Reload policy for each test without affecting other suites or relying on an environment file. */
export function configure(parent: string, project = false, shared = false) {
  const values = {
    DISCORD_CHANNEL_IDS: parent,
    ORGANIZER_CHANNEL_IDS: project ? "" : parent,
    WACK_CHANNEL_POLICY: JSON.stringify({
      [parent]: {
        environment: project ? "project" : "organizer",
        initiative: "off",
        memory: project ? "project" : "review",
        projectScope: shared ? "parent" : "thread",
        capabilities: ["memory.propose", "memory.review", "public.read"],
        cooldownSeconds: 0,
        dailyBudget: 0,
      },
    }),
  };
  for (const [key, value] of Object.entries(values)) {
    const prior = process.env[key];
    reset.push(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
    process.env[key] = value;
  }
}

/** Each fixture has its own tables so concurrent review and rollback use real transactions. */
export async function fixture() {
  const db = createClient({ url: "file::memory:" });
  clients.push(db);
  for (const migration of ["0003_memory", "0009_memory"])
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../../../../migrations", migration + ".sql")).text(),
    );
  const subject: Subject = {
    parent: "810000000000000001",
    thread: "810000000000000002",
    owner: "810000000000000003",
    source: "810000000000000004",
    organizer: true,
  };
  configure(subject.parent);
  return { db, subject };
}

/** Preserve coverage for project records written before scope followed the requester. */
export async function legacyProject(db: Client, scope: string) {
  await db.batch(
    [
      { sql: "UPDATE memories SET scope_type='project', scope_id=?", args: [scope] },
      { sql: "UPDATE memory_evidence SET source_scope='project', scope_id=?", args: [scope] },
    ],
    "write",
  );
}
