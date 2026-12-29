import { expect, test } from "bun:test";

import { panic } from "better-result";
/** @fileoverview Rehearse Discord handoff and retries on a disposable loopback Redis instance. */
import { RedisClient } from "bun";

import { Ledger } from "../gateway/ledger.ts";

const url = process.env["REDIS_TEST_URL"];
const redisTest = test.skipIf(!url);

function fixture() {
  const target = url && URL.parse(url);
  if (
    !target ||
    target.protocol !== "redis:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
  ) {
    return panic("Use a disposable loopback REDIS_TEST_URL");
  }
  const client = new RedisClient(target.href);
  const namespace = crypto.randomUUID();
  const prefix = `{${namespace}}`;
  const lease = prefix + ":writer";
  const pending = prefix + ":pending";
  const receipt = pending + ":done:first";
  return {
    client,
    lease,
    receipt,
    previous: new Ledger(client, namespace),
    next: new Ledger(client, namespace),
    async [Symbol.asyncDispose]() {
      await client.del(lease, pending, receipt, pending + ":done:second", pending + ":done:third");
      client.close();
    },
  };
}

redisTest(
  "only one daemon admits a delivery and stale results cannot change the terminal paint",
  async () => {
    await using box = fixture();
    const { previous, next } = box;
    expect(await previous.acquire()).toBe(true);
    expect(await next.acquire()).toBe(false);
    expect(await next.admit("first", "new")).toBe(false);
    const admits = await Promise.all([
      previous.admit("first", "new"),
      previous.admit("first", "new"),
    ]);
    expect(admits.filter(Boolean)).toHaveLength(1);
    expect(await previous.replace("first", "new", "final")).toBe(true);
    expect(await previous.replace("first", "new", "stale")).toBe(false);
    expect(await previous.finish("first", "new")).toBe(false);
    expect(await previous.entries()).toEqual([["first", "final"]]);
    expect(await next.entries()).toEqual([]);
  },
);

redisTest(
  "lease expiry fences the old writer while the successor recovers an unacknowledged paint",
  async () => {
    await using box = fixture();
    const { previous, next, client, lease } = box;
    expect(await previous.acquire()).toBe(true);
    expect(await previous.admit("first", "final")).toBe(true);
    await client.expire(lease, 0);
    expect(await previous.renew()).toBe(false);
    expect(await next.acquire()).toBe(true);
    expect(await previous.replace("first", "final", "stale")).toBe(false);
    expect(await previous.finish("first", "final")).toBe(false);
    await previous.release();
    expect(await next.renew()).toBe(true);
    expect(await next.entries()).toEqual([["first", "final"]]);
    expect(await next.admit("first", "duplicate")).toBe(false);
    expect(await next.finish("first", "final")).toBe(true);
    expect(await next.entries()).toEqual([]);
    expect(await next.finish("first", "final")).toBe(false);
    expect(await next.admit("first", "duplicate")).toBe(false);
    expect(await client.ttl(box.receipt)).toBeGreaterThan(86_390);
    await next.release();
    expect(await next.renew()).toBe(false);
  },
);

redisTest(
  "a grouped delivery claims all source IDs atomically, including across restarts",
  async () => {
    await using box = fixture();
    const { previous, next } = box;
    expect(await previous.acquire()).toBe(true);
    expect(await previous.admit("first", "group", ["second", "third"])).toBe(true);
    await previous.release();
    expect(await next.acquire()).toBe(true);
    expect(await next.admit("second", "replayed")).toBe(false);
    expect(await next.admit("fourth", "overlap", ["third"])).toBe(false);
    expect(await next.entries()).toEqual([["first", "group"]]);
    expect(await next.finish("first", "group")).toBe(true);
    expect(await next.admit("third", "replayed")).toBe(false);
    await next.release();
  },
);
