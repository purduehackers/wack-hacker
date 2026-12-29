/** @fileoverview Rehearse legacy SET NX claims against the new community lease on loopback Redis. */
import { expect, test } from "bun:test";

import { Ledger } from "../../community/coordination.ts";
import { wackHackerId } from "../../shared/core/discord/constants.ts";
import { fixture } from "../machines/redis.ts";

const redisTest = test.skipIf(!process.env.REDIS_TEST_URL);

redisTest(
  "Wack Hacker and its previous sandbox honor each other's claims in both directions",
  async () => {
    await using box = fixture();
    const { redis } = box;
    const ns = "wack:" + wackHackerId;
    const writer = new Ledger(redis, ns);
    const devver = new Ledger(redis, box.namespace);
    const cleanupKeys: string[] = [];
    await using _cleanup = {
      async [Symbol.asyncDispose]() {
        await writer.release();
        if (cleanupKeys.length) await redis.del(...cleanupKeys);
      },
    };
    expect(await writer.acquire()).toBe(true);
    expect(await devver.acquire()).toBe(true);
    for (const [current, previous] of [
      ["community:schedule:commit-overflow.reconcile:", "bot:schedule:commit-overflow.reconcile:"],
      ["community:event:commit-overflow.join:", "dedup:commit-overflow.join:"],
    ] as const) {
      for (const order of ["old", "new", "race"]) {
        const suffix = crypto.randomUUID();
        const key = current + suffix;
        const prior = previous + suffix;
        cleanupKeys.push(prior, "{" + ns + "}:pending:done:state:" + key);
        const old = async () => (await redis.set(prior, "1", "NX", "EX", 300)) === "OK";
        const next = () => writer.cas(key, undefined, "claimed", 300);
        expect(await devver.cas(key, undefined, "claimed", 300)).toBe(true);
        expect(await redis.exists(prior)).toBe(false);
        if (order === "old") expect(await old()).toBe(true);
        if (order === "new") expect(await next()).toBe(true);
        const winners = await Promise.all([old(), next()]);
        expect(winners.filter(Boolean)).toHaveLength(Number(order === "race"));
        expect(await redis.get(prior)).toBe("1");
        expect(await redis.ttl(prior)).toBeGreaterThan(0);
        if (order === "old") expect(await writer.read(key)).toBeUndefined();
        if (order === "new") {
          expect(await writer.cas(key, "claimed", "confirmed", 300)).toBe(true);
          expect(await writer.read(key)).toBe("confirmed");
        }
      }
    }
  },
);
