import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import {
  grantSave,
  readSaveGrant,
  remindersEnabled,
  revokeSave,
  setReminders,
  type GrantStore,
  type ReminderStore,
} from "../../shared/core/commit-overflow.ts";

function memory() {
  const entries = new Map<string, unknown>();
  const ttl = new Map<string, number>();
  const store: GrantStore = {
    async get(key) {
      return entries.get(key);
    },
    async set(key, value, options) {
      entries.set(key, value);
      ttl.set(key, options.ex);
      return "OK";
    },
    async del(key) {
      return Number(entries.delete(key));
    },
  };
  return { entries, ttl, store };
}

const grant = {
  by: "800000000000000001",
  owner: "800000000000000001",
  thread: "900000000000000001",
  at: 1_798_000_000_000,
};

test("a save grant round-trips, outlives the season and can be revoked", async () => {
  const redis = memory();
  const { store } = redis;
  await grantSave(store, "900000000000000005", grant);
  expect(await readSaveGrant(store, "900000000000000005")).toEqual(grant);
  expect(await readSaveGrant(store, "900000000000000006")).toBeUndefined();
  expect(redis.ttl.get("wack:commit-overflow:saved:v1:900000000000000005")).toBeGreaterThan(
    365 * 24 * 60 * 60,
  );
  await revokeSave(store, "900000000000000005");
  expect(await readSaveGrant(store, "900000000000000005")).toBeUndefined();
});

function reminderMemory(): ReminderStore {
  const off = new Set<string>();
  return {
    async sismember(_key, member) {
      return Number(off.has(member));
    },
    async sadd(_key, ...members) {
      for (const member of members) off.add(member);
      return members.length;
    },
    async srem(_key, ...members) {
      let removed = 0;
      for (const member of members) if (off.delete(member)) removed++;
      return removed;
    },
  };
}

test("Commit Overflow reminders default on and can be turned off", async () => {
  const store = reminderMemory();
  expect(await remindersEnabled(store, "800000000000000001")).toBe(true);
  await setReminders(store, "800000000000000001", false);
  expect(await remindersEnabled(store, "800000000000000001")).toBe(false);
  await setReminders(store, "800000000000000001", true);
  expect(await remindersEnabled(store, "800000000000000001")).toBe(true);
});

test("malformed grants never authorize a marker", async () => {
  const redis = memory();
  const { store } = redis;
  redis.entries.set("wack:commit-overflow:saved:v1:1", { ...grant, owner: "me" });
  redis.entries.set("wack:commit-overflow:saved:v1:2", "yes");
  expect(await readSaveGrant(store, "1")).toBeUndefined();
  expect(await readSaveGrant(store, "2")).toBeUndefined();
  await rejects(grantSave(store, "3", { ...grant, thread: "x" }));
});
