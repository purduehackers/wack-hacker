import { expect, test } from "bun:test";

import { panic } from "better-result";

import { guildId } from "../../../shared/access.ts";
import { readSaveGrant, type GrantStore } from "../core/commit-overflow.ts";
import { changeMarker, updateId } from "./commit-overflow-marker.ts";

const target = {
  actor: "100000000000000001",
  owner: "100000000000000001",
  message: "100000000000000002",
  thread: "100000000000000003",
  posted: Date.parse("2026-12-28T00:00:00Z"),
};
const { message, thread } = target;

function fixture() {
  const values = new Map<string, unknown>();
  const expiry = new Map<string, number>();
  const redis: GrantStore = {
    get: async (key) => values.get(key),
    set: async (key, entry, options) => {
      values.set(key, entry);
      expiry.set(key, options.ex);
      return "OK";
    },
    del: async (key) => values.delete(key),
  };
  const writes: string[] = [];
  const access = {
    renew: async () => true,
    add: async () => {
      const grant = await readSaveGrant(redis, message);
      writes.push(
        grant?.by === target.actor && grant.thread === thread && grant.owner === target.owner
          ? "marked"
          : "unbound",
      );
    },
    remove: [async () => writes.push((await readSaveGrant(redis, message)) ? "stale" : "removed")],
  };
  return { values, redis, expiry, writes, access };
}

test("an update link cannot target a different project or guild", () => {
  const link = "https://discord.com/channels/" + guildId + "/" + thread + "/" + message;
  expect(updateId(thread, message)).toBe(message);
  expect(updateId(thread, link)).toBe(message);
  expect(updateId(thread, link.replace(guildId, target.actor))).toBeUndefined();
  expect(updateId(thread, link.replace(thread, target.actor))).toBeUndefined();
  expect(updateId(thread, link + "/extra")).toBeUndefined();
});

test("saving binds the grant before writing and unsaving revokes before removing reactions", async () => {
  const { redis, writes, access } = fixture();
  expect(await changeMarker("save", false, target, access, redis)).toContain("Marked");
  expect(writes).toEqual(["marked"]);
  expect(await changeMarker("unsave", false, target, access, redis)).toContain("Removed");
  expect(writes).toEqual(["marked", "removed"]);
  expect(await readSaveGrant(redis, message)).toBeUndefined();
});

test("a rehearsal uses temporary storage and never grants publication or edits Discord", async () => {
  const { redis, values, expiry, writes, access } = fixture();
  expect(await changeMarker("save", true, target, access, redis)).toContain("Rehearsal");
  expect(await readSaveGrant(redis, message)).toBeUndefined();
  expect([...values.keys()]).toEqual([expect.stringContaining("rehearsal")]);
  expect([...expiry.values()]).toEqual([86_400]);
  expect(await changeMarker("unsave", true, target, access, redis)).toContain("cleared");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("a lost acknowledgement revokes publication and never automatically retries", async () => {
  const { redis, writes, access } = fixture();
  const broken = {
    ...access,
    add: async () => {
      await access.add();
      return panic("lost acknowledgement");
    },
  };
  expect(await changeMarker("save", false, target, broken, redis)).toContain("couldn't confirm");
  expect(writes).toEqual(["marked"]);
  expect(await readSaveGrant(redis, message)).toBeUndefined();
});

test("access lost before or during reservation prevents publication", async () => {
  const { redis, values, writes, access } = fixture();
  const denied = { ...access, renew: async () => false };
  expect(await changeMarker("save", true, target, denied, redis)).toContain("verify access");
  const stale = { ...access, renew: async () => values.size === 0 };
  expect(await changeMarker("save", false, target, stale, redis)).toContain("verify access");
  const failed = { ...access, renew: async () => values.size === 0 || panic("lookup failed") };
  expect(await changeMarker("save", false, target, failed, redis)).toContain("verify access");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});

test("the season cutoff excludes a post exactly at 6 am in Indianapolis", async () => {
  const { redis, values, writes, access } = fixture();
  const late = { ...target, posted: Date.parse("2027-01-12T11:00:00Z") };
  expect(await changeMarker("save", false, late, access, redis)).toContain("season closed");
  expect(values.size).toBe(0);
  expect(writes).toEqual([]);
});
