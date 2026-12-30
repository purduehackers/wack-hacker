/** @fileoverview The real Eve schedule must never use a member session or send a Discord message. */

import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic } from "better-result";

import schedule from "../agent/schedules/routines.ts";
import * as storage from "../lib/database.ts";
import { RoutineStore } from "../lib/routine-store.ts";

const at = Date.parse("2027-01-11T23:00:00Z");
const bot = "111111111111111111";
const parent = "222222222222222222";
const occurrenceId = "project-checkin:" + parent + ":2027-01-11";
const scheduled = {
  to: () => panic("Unexpected cross-channel session"),
  waitUntil: () => panic("Unexpected untracked work"),
  appAuth: {
    principalType: "runtime",
    principalId: "eve:app",
    authenticator: "app",
    attributes: {},
  },
} as const;

function configure(cleanup: DisposableStack) {
  const environment = {
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: parent,
    ORGANIZER_CHANNEL_IDS: "",
    TURSO_DATABASE_URL: "",
    TURSO_AUTH_TOKEN: "",
    WACK_ROUTINES: JSON.stringify({ [parent]: { revision: 1, routines: ["project-checkin"] } }),
    WACK_CHANNEL_POLICY: JSON.stringify({
      [parent]: {
        environment: "project",
        memory: "ephemeral",
        initiative: "assist",
        capabilities: ["public.read", "public.create"],
        cooldownSeconds: 300,
        dailyBudget: 1,
      },
    }),
  };
  for (const [name, setting] of Object.entries(environment)) {
    const previous = process.env[name];
    cleanup.defer(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = setting;
  }
}

test.serial(
  "only an authenticated Eve schedule can enqueue the reviewed project check-in",
  async () => {
    using cleanup = new DisposableStack();
    configure(cleanup);
    const db = cleanup.adopt(createClient({ url: "file::memory:" }), (client) => client.close());
    for (const migration of ["0003_memory", "0004_operations", "0005_routines"]) {
      const path = join(import.meta.dir, "../../../migrations", migration + ".sql");
      await db.executeMultiple(await Bun.file(path).text());
    }
    const store = new RoutineStore(db, bot);
    const timer = spyOn(Date, "now").mockReturnValue(at);
    cleanup.defer(() => timer.mockRestore());
    const mock = spyOn(storage, "database").mockReturnValue(db);
    cleanup.defer(() => mock.mockRestore());
    expect(schedule.timezone).toBe("America/Indiana/Indianapolis");
    await schedule.run({
      ...scheduled,
      appAuth: {
        principalType: "user",
        principalId: parent,
        authenticator: "discord",
        attributes: {},
      },
    });
    expect(mock).not.toHaveBeenCalled();
    expect(await store.read(occurrenceId)).toBeUndefined();
    await schedule.run(scheduled);
    await schedule.run(scheduled);
    expect(await store.due(at)).toHaveLength(1);
    expect((await store.read(occurrenceId))?.phase).toBe("eligible");
    delete process.env.WACK_ROUTINES;
    timer.mockReturnValue(at + 900_000);
    await schedule.run(scheduled);
    expect((await store.read(occurrenceId))?.phase).toBe("expired");
  },
);
