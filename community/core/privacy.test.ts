/** @fileoverview Test pilot consent independently of the main bot's opt-out set. */
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { panic } from "better-result";

import { devverId, wackHackerId } from "./discord/constants.ts";
import { explicitConsent, isOptedOut, optIn, optOut } from "./privacy.ts";
import { closeRedis, getRedis } from "./redis/loopback.ts";

const url = process.env.REDIS_TEST_URL;

function pilot() {
  const before = process.env.DISCORD_BOT_CLIENT_ID;
  process.env.DISCORD_BOT_CLIENT_ID = devverId;
  return {
    [Symbol.dispose]() {
      if (before === undefined) delete process.env.DISCORD_BOT_CLIENT_ID;
      else process.env.DISCORD_BOT_CLIENT_ID = before;
    },
  };
}

test("consent lookup failures cannot signal permission to upload", async () => {
  using _env = pilot();
  expect(explicitConsent()).toBe(true);
  process.env.DISCORD_BOT_CLIENT_ID = "100000000000000002";
  expect(explicitConsent()).toBe(true);
  expect(await isOptedOut({ sismember: async () => 0 }, "user")).toBe(true);
  expect(await isOptedOut({ sismember: async () => 2 }, "user")).toBe(true);
  await rejects(isOptedOut({ sismember: async () => panic("offline") }, "user"));
});

test.skipIf(!url)(
  "the pilot requires individual consent and honors imported opt-outs",
  async () => {
    if (!url) return panic("Missing disposable test redis");
    using _env = pilot();
    await using cleanup = new AsyncDisposableStack();
    const member = crypto.randomUUID();
    const other = crypto.randomUUID();
    const veto = "wack:privacy:opted-out:v1";
    const grant = "wack:privacy:opted-in:v1";
    const redis = getRedis({ url });
    cleanup.defer(() => closeRedis());
    cleanup.defer(async () => {
      await redis.srem(veto, member);
      await redis.srem(grant, member);
    });
    expect(await isOptedOut(redis, member)).toBe(true);
    await optIn(redis, member);
    expect(await isOptedOut(redis, member)).toBe(false);
    expect(await isOptedOut(redis, other)).toBe(true);
    await redis.sadd(veto, member);
    expect(await isOptedOut(redis, member)).toBe(true);
    await optIn(redis, member);
    await optOut(redis, member);
    expect(await redis.sismember(grant, member)).toBe(0);
    expect(await isOptedOut(redis, member)).toBe(true);
    process.env.DISCORD_BOT_CLIENT_ID = wackHackerId;
    expect(explicitConsent()).toBe(false);
    expect(await isOptedOut(redis, other)).toBe(false);
    expect(await isOptedOut(redis, member)).toBe(true);
  },
);
