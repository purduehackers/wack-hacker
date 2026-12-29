/** @fileoverview Use real schedule and occurrence rows to check approval replay and delivery boundaries. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic } from "better-result";

import { channelPolicy, type ChannelPolicy } from "../shared/policy.ts";
import {
  dueReminders,
  listReminders,
  reminderContent,
  reminderScope,
  saveReminder,
} from "../shared/reminders.ts";
import { RoutineStore } from "../shared/routine-store.ts";
import { plans, triggered } from "../shared/routines.ts";
import { bot, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

const { owner, parent } = pilot;
const other = "100000000000000005";
const now = Date.parse("2027-03-13T12:00:00Z");
const at = now + 120_000;
const once = { type: "once", runAt: "2027-03-13T07:02:00-05:00" } as const;
const create = { action: "create", text: "Bring the badge printer.", schedule: once } as const;
const actionId = "a".repeat(64);
const policy: ChannelPolicy = {
  environment: "organizer",
  initiative: "assist",
  memory: "review",
  capabilities: ["public.read", "public.create", "organization.read", "organization.write"],
  dailyBudget: 3,
  cooldownSeconds: 600,
};

function plan(revision = 1, optOuts: string[] = []) {
  return JSON.stringify({ [parent]: { revision, optOuts, routines: ["reminder"] } });
}

async function fixture(cleanup: DisposableStack) {
  const saved = process.env.WACK_ROUTINES;
  cleanup.defer(() => {
    if (saved === undefined) delete process.env.WACK_ROUTINES;
    else process.env.WACK_ROUTINES = saved;
  });
  process.env.WACK_ROUTINES = plan();
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [parent]: policy });
  const scope = reminderScope(owner, parent);
  if (!scope) return panic("Missing reminder permissions");
  const db = cleanup.adopt(createClient({ url: "file::memory:" }), (client) => client.close());
  for (const file of ["0005_routines", "0011_reminders"])
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations/" + file + ".sql")).text(),
    );
  return { db, scope };
}

test.serial("one approval owns one immutable schedule and a short delivery window", async () => {
  using cleanup = new DisposableStack();
  const { db, scope } = await fixture(cleanup);
  const saved = await saveReminder(db, scope, create, actionId, now);
  if (!saved) return panic("Missing approved reminder");
  expect(await saveReminder(db, scope, create, actionId, now + 100)).toEqual(saved);
  expect(
    await saveReminder(db, scope, { ...create, text: "Other message" }, actionId, now),
  ).toBeUndefined();
  expect(await listReminders(db, scope, now)).toMatchObject([
    { ...saved, text: create.text, status: "active", nextRunAt: at },
  ]);
  expect(await dueReminders(db, bot, at - 1)).toEqual([]);
  const due = await dueReminders(db, bot, at);
  const [job] = due;
  if (!job) return panic("One reminder should be due");
  expect(due).toHaveLength(1);
  expect(job).toMatchObject({ speakerId: owner, scheduledAt: at, destinationId: parent });
  expect(await dueReminders(db, bot, at + 899_999)).toEqual(due);
  expect(await reminderContent(db, bot, job.key, at)).toMatchObject({
    text: create.text,
    ...job,
  });
  for (const timestamp of [at - 1, at + 900_000])
    expect(await reminderContent(db, bot, job.key, timestamp)).toBeUndefined();
  expect(await reminderContent(db, other, job.key, at)).toBeUndefined();
  expect(await reminderContent(db, bot, job.key + "x", at)).toBeUndefined();
  expect(await dueReminders(db, bot, at + 900_000)).toEqual([]);
  expect(await listReminders(db, scope, at + 900_000)).toMatchObject([{ status: "expired" }]);
});

test.serial("another organizer cannot list, revise or cancel the requester's post", async () => {
  using cleanup = new DisposableStack();
  const { db, scope } = await fixture(cleanup);
  const saved = await saveReminder(db, scope, create, actionId, now);
  const peer = reminderScope(other, parent);
  if (!saved || !peer) return panic("Expected two independent organizers");
  expect(await listReminders(db, peer, now)).toEqual([]);
  const edit = { ...create, ...saved, action: "edit", text: "Someone else's text" } as const;
  expect(await saveReminder(db, peer, edit, "b".repeat(64), now)).toBeUndefined();
  expect(
    await saveReminder(db, peer, { action: "cancel", ...saved }, "c".repeat(64), now),
  ).toBeUndefined();
  expect(await listReminders(db, scope, now)).toMatchObject([{ ...saved, text: create.text }]);
});

test.serial(
  "a competing edit loses its revision and queued jobs cannot outlive cancellation",
  async () => {
    using cleanup = new DisposableStack();
    const { db, scope } = await fixture(cleanup);
    const saved = await saveReminder(db, scope, create, actionId, now);
    const [queued] = await dueReminders(db, bot, at);
    if (!saved || !queued) return panic("Missing queued reminder");
    const next = at + 60_000;
    const schedule = { type: "once", runAt: new Date(next).toISOString() } as const;
    const edit = { ...saved, action: "edit", text: "Bring a soldering iron.", schedule } as const;
    const revisions = await Promise.all([
      saveReminder(db, scope, edit, "b".repeat(64), at),
      saveReminder(db, scope, { ...edit, text: "Alternative" }, "c".repeat(64), at),
    ]);
    const winners = revisions.filter((item) => !!item);
    expect(winners).toHaveLength(1);
    const [winner] = winners;
    const [latest] = await dueReminders(db, bot, next);
    if (!winner || !latest) return panic("Missing replacement reminder");
    expect(winner).toEqual({ id: saved.id, revision: saved.revision + 1 });
    expect(await reminderContent(db, bot, queued.key, at)).toBeUndefined();
    expect(latest.key).not.toBe(queued.key);
    expect(
      await saveReminder(db, scope, { action: "cancel", ...saved }, "d".repeat(64), at),
    ).toBeUndefined();
    expect(
      await saveReminder(db, scope, { action: "cancel", ...winner }, "e".repeat(64), next),
    ).toBeDefined();
    expect(await reminderContent(db, bot, latest.key, next)).toBeUndefined();
    expect(await dueReminders(db, bot, next)).toEqual([]);
    expect(await listReminders(db, scope, next)).toMatchObject([{ status: "cancelled", text: "" }]);
  },
);

test.serial(
  "scope loss, policy changes and opt-outs invalidate an approved occurrence",
  async () => {
    using cleanup = new DisposableStack();
    const { db, scope } = await fixture(cleanup);
    await saveReminder(db, scope, create, actionId, now);
    const [queued] = await dueReminders(db, bot, at);
    if (!queued) return panic("Missing queued reminder");
    process.env.WACK_ROUTINES = plan(2);
    const changed = reminderScope(owner, parent);
    if (!changed) return panic("Expected the new plan to allow fresh reminders");
    expect(await listReminders(db, changed, now)).toMatchObject([{ status: "policy-changed" }]);
    expect(await listReminders(db, scope, now)).toEqual([]);
    expect(await saveReminder(db, scope, create, "c".repeat(64), now)).toBeUndefined();
    for (const raw of [plan(2), plan(1, [owner]), "{}"]) {
      process.env.WACK_ROUTINES = raw;
      expect(await reminderContent(db, bot, queued.key, at)).toBeUndefined();
      expect(await dueReminders(db, bot, at)).toEqual([]);
    }
    process.env.WACK_ROUTINES = plan();
    for (const patch of [
      { initiative: "off" },
      { dailyBudget: 0 },
      { capabilities: ["public.read", "public.create"] },
      { capabilities: ["public.read", "public.create", "organization.write"] },
    ] satisfies Partial<ChannelPolicy>[]) {
      process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [parent]: { ...policy, ...patch } });
      expect(reminderScope(owner, parent)).toBeUndefined();
      expect(await reminderContent(db, bot, queued.key, at)).toBeUndefined();
    }
    process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [parent]: policy });
    process.env.ORGANIZER_CHANNEL_IDS = "";
    expect(reminderScope(owner, parent)).toBeUndefined();
    expect(await reminderContent(db, bot, queued.key, at)).toBeUndefined();
  },
);

test.serial("an invalid time, timezone or cron cannot arm a post", async () => {
  using cleanup = new DisposableStack();
  const { db, scope } = await fixture(cleanup);
  const recurring = {
    type: "recurring",
    cron: "0 9 * * *",
    timezone: "America/Indiana/Indianapolis",
  } as const;
  for (const schedule of [
    { ...once, runAt: new Date(now).toISOString() },
    { ...once, runAt: "2027-03-13T07:02:00" },
    { ...recurring, cron: "* * * * * *" },
    { ...recurring, cron: "60 24 * * *" },
    { ...recurring, timezone: "not/a-zone" },
  ])
    expect(await saveReminder(db, scope, { ...create, schedule }, actionId, now)).toBeUndefined();
  expect(await listReminders(db, scope, now)).toEqual([]);
});

test.serial(
  "daily reminders stay at 9 am Indianapolis time across the spring clock change",
  async () => {
    using cleanup = new DisposableStack();
    const { db, scope } = await fixture(cleanup);
    const schedule = {
      type: "recurring",
      cron: "0 9 * * *",
      timezone: "America/Indiana/Indianapolis",
    } as const;
    expect(await saveReminder(db, scope, { ...create, schedule }, actionId, now)).toBeDefined();
    const saturday = Date.parse("2027-03-13T14:00:00Z");
    const sunday = Date.parse("2027-03-14T13:00:00Z");
    const [first] = await dueReminders(db, bot, saturday);
    const [second] = await dueReminders(db, bot, sunday);
    if (!first || !second) return panic("Missing recurring reminders");
    expect(first.key).not.toBe(second.key);
    expect(second.scheduledAt - first.scheduledAt).toBe(23 * 3_600_000);
    expect(await reminderContent(db, bot, first.key, sunday)).toBeUndefined();
    expect(await dueReminders(db, bot, sunday + 3_600_000)).toEqual([]);
    expect(await listReminders(db, scope, saturday + 1)).toMatchObject([
      { status: "active", nextRunAt: sunday },
    ]);
  },
);

test.serial(
  "a late tick recovers the latest approved minute until its successor starts",
  async () => {
    using cleanup = new DisposableStack();
    const { db, scope } = await fixture(cleanup);
    const schedule = { type: "recurring", cron: "* * * * *", timezone: "UTC" } as const;
    expect(await saveReminder(db, scope, { ...create, schedule }, actionId, now)).toBeDefined();
    expect(await dueReminders(db, bot, now)).toEqual([]);
    const [job] = await dueReminders(db, bot, at);
    if (!job) return panic("Missing scheduled minute");
    expect(await dueReminders(db, bot, at + 59_999)).toEqual([job]);
    expect(await reminderContent(db, bot, job.key, at + 59_999)).toMatchObject(job);
    expect(await reminderContent(db, bot, job.key, at + 60_000)).toBeUndefined();
    expect(await dueReminders(db, bot, at + 60_000)).toMatchObject([{ scheduledAt: at + 60_000 }]);
  },
);

for (const phase of ["completed", "unknown"] as const)
  test.serial(
    "a once-only reminder reports delivery as " + phase + " from its own receipt",
    async () => {
      using cleanup = new DisposableStack();
      const { db, scope } = await fixture(cleanup);
      await saveReminder(db, scope, create, actionId, now);
      const [signal] = await dueReminders(db, bot, at);
      if (!signal) return panic("Missing due signal");
      const job = triggered("reminder", signal, plans()[parent], channelPolicy(parent));
      if (!job) return panic("Missing reminder occurrence");
      const store = new RoutineStore(db, bot);
      expect(await store.schedule(job)).toBe(true);
      expect(await store.due(at)).toHaveLength(1);
      const claim = await store.claim(job, at);
      if (!claim) return panic("Missing reminder claim");
      for (const step of ["investigating", "prepared", "submitted"] as const)
        expect(await store.advance(claim, step, at)).toBe(true);
      expect(
        await store.advance(claim, phase, at, phase === "completed" ? other : "ack lost"),
      ).toBe(true);
      const [listed] = await listReminders(db, scope, at + 1);
      expect(listed?.lastDelivery).toBe(phase);
      expect(listed?.status === "completed").toBe(phase === "completed");
      expect(await store.schedule(job)).toBe(false);
      expect(await store.due(at + 1)).toEqual([]);
    },
  );

test.serial("a prompt needs its own approval and remains a prompt after recovery", async () => {
  using cleanup = new DisposableStack();
  const { db, scope } = await fixture(cleanup);
  const task = { ...create, schedule: { ...once, mode: "prompt" as const } };
  expect(await saveReminder(db, scope, task, actionId, now)).toBeDefined();
  expect(await saveReminder(db, scope, create, actionId, now)).toBeUndefined();
  const [job] = await dueReminders(db, bot, at);
  if (!job) return panic("Missing prompt");
  expect(await reminderContent(db, bot, job.key, at)).toMatchObject({
    prompt: true,
    text: create.text,
  });
});
