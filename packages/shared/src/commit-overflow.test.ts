import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { grantSave, readSaveGrant, revokeSave, type GrantStore } from "./commit-overflow.ts";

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

test("malformed grants never authorize a marker", async () => {
  const redis = memory();
  const { store } = redis;
  redis.entries.set("wack:commit-overflow:saved:v1:1", { ...grant, owner: "me" });
  redis.entries.set("wack:commit-overflow:saved:v1:2", "yes");
  expect(await readSaveGrant(store, "1")).toBeUndefined();
  expect(await readSaveGrant(store, "2")).toBeUndefined();
  await rejects(grantSave(store, "3", { ...grant, thread: "x" }));
});
