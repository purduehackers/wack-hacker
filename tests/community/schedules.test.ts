/** @fileoverview Run the standalone timer against a local Redis store without a Discord login. */
import { expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { Client, Events, SnowflakeUtil } from "discord.js";

import { minute, tickScope } from "../../community/clock.ts";
import { Ledger } from "../../community/coordination.ts";
import { dispatchSchedule, slotKey } from "../../community/framework/schedules.ts";
import { identified } from "../../community/index.ts";
import { Tasks } from "../../community/lifecycle.ts";
import * as workflows from "../../community/registry.ts";
import { listen } from "../../community/runtime.ts";
import { settings } from "../../community/settings.ts";
import { guildId } from "../../shared/discord-members.ts";
import { fixture } from "../machines/redis.ts";

const redisTest = test.skipIf(!process.env.REDIS_TEST_URL);
const at = Date.parse("2027-01-16T04:58:00Z");
const parent = "100000000000000002";

function setup(cleanup: DisposableStack) {
  const environment = {
    DISCORD_BOT_CLIENT_ID: SnowflakeUtil.generate().toString(),
    DISCORD_BOT_TOKEN: "test-only",
    DISCORD_CHANNEL_IDS: parent,
    COMMUNITY_CHANNEL_IDS: parent,
    COMMUNITY_ORGANIZER_CHANNEL_IDS: "",
    ORGANIZER_CHANNEL_IDS: "",
    COMMUNITY_PERMISSIONS: "{}",
    COMMUNITY_CHANNEL_MODES: "{}",
    REDIS_URL: "redis://127.0.0.1:6379",
  };
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    cleanup.defer(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const clock = spyOn(Date, "now").mockReturnValue(at + 14_000);
  cleanup.defer(() => clock.mockRestore());
  const tick = tickScope() ?? panic("Expected a configured bot");
  return { config: settings.parse(environment), clock, tick };
}

test.serial("a mismatched Discord application or missing guild prevents startup", async () => {
  using cleanup = new DisposableStack();
  const { config } = setup(cleanup);
  const client = new Client({ intents: [] });
  await using _close = {
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
  expect(identified(client, config)).toBe(false);
  const user = { id: config.DISCORD_BOT_CLIENT_ID };
  Object.assign(client, { user, isReady: () => true });
  expect(identified(client, config)).toBe(false);
  Object.assign(client.guilds.cache, { has: (id: string) => id === guildId });
  expect(identified(client, config)).toBe(true);
  user.id = parent;
  expect(identified(client, config)).toBe(false);
  expect(minute(at + 59_999)).toBe(at);
});

test("shutdown stops intake and waits for admitted handlers within a bound", async () => {
  const tasks = new Tasks();
  const done = Promise.withResolvers<void>();
  let calls = 0;
  void tasks.track(async () => {
    await done.promise;
    calls++;
  });
  expect(await tasks.drain(5)).toBe(false);
  await tasks.track(async () => {
    calls++;
  });
  expect(calls).toBe(0);
  done.resolve();
  expect(await tasks.drain()).toBe(true);
  expect(calls).toBe(1);
});

redisTest(
  "the local timer dispatches once per minute and cannot cross a policy change",
  async () => {
    using cleanup = new DisposableStack();
    const { config, clock, tick } = setup(cleanup);
    await using box = fixture();
    const client = new Client<true>({ intents: [] });
    await using _close = {
      async [Symbol.asyncDispose]() {
        await client.destroy();
      },
    };
    Object.assign(client, { user: { id: tick.bot } });
    const deliveries: number[] = [];
    const registry = spyOn(workflows, "registry").mockReturnValue({
      commands: [],
      events: [],
      schedules: [
        {
          name: "photos",
          cron: "* * * * *",
          async run({ renew }) {
            if (await renew()) deliveries.push(minute(Date.now()));
            return Result.ok();
          },
        },
      ],
    });
    cleanup.defer(() => registry.mockRestore());
    const tasks = new Tasks();
    const writer = new Ledger(box.redis, box.namespace);
    expect(await writer.acquire()).toBe(true);
    const run = listen(client, config, writer, box.redis, tasks);
    expect(client.listenerCount(Events.InteractionCreate)).toBe(1);
    for (const offset of [0, 60_000]) {
      clock.mockReturnValue(at + offset + 14_000);
      run();
      run();
      const receipt = slotKey("photos", at + offset);
      for (let retry = 0; retry < 100 && (await writer.read(receipt)) !== "confirmed"; retry++)
        await Bun.sleep(5);
      expect(await writer.read(receipt)).toBe("confirmed");
    }
    process.env.COMMUNITY_CHANNEL_MODES = JSON.stringify({ [parent]: "off" });
    expect(tickScope()?.revision).not.toBe(tick.revision);
    clock.mockReturnValue(at + 120_000);
    run();
    expect(await tasks.drain()).toBe(true);
    expect(deliveries).toEqual([at, at + 60_000]);
    expect(await writer.read(slotKey("photos", at + 120_000))).toBeUndefined();
    await writer.release();
  },
);

redisTest(
  "the countdown can finish the midnight edit but a late tick cannot start a countdown",
  async () => {
    await using box = fixture();
    const ledger = new Ledger(box.redis, box.namespace);
    expect(await ledger.acquire()).toBe(true);
    const tick = { bot: parent, at, revision: "a".repeat(64) };
    let now = at + 120_000;
    const allowed: boolean[] = [];
    const input = {
      ledger,
      tick,
      current: () => tick,
      now: () => now,
      job: {
        name: "hack-night-countdown",
        cron: "58 23 * * 5",
        async execute(renew: () => Promise<boolean>) {
          for (const age of [119_999, 120_000, 129_999, 130_000]) {
            now = at + age;
            allowed.push(await renew());
          }
          return Result.ok();
        },
      },
    };
    expect(await dispatchSchedule(input)).toBe("skipped");
    now = at + 5_000;
    expect(await dispatchSchedule(input)).toBe("confirmed");
    expect(allowed).toEqual([true, true, true, false]);
    now = at + 5_000;
    input.job.name = "other";
    expect(await dispatchSchedule(input)).toBe("confirmed");
    expect(allowed.slice(4)).toEqual([true, false, false, false]);
  },
);

for (const name of [
  "commit-overflow.reconcile",
  "commit-overflow.remind",
  "commit-overflow.catchup",
]) {
  redisTest(
    `${name} keeps a long scan fenced without admitting late or duplicate starts`,
    async () => {
      await using box = fixture();
      const ledger = new Ledger(box.redis, box.namespace);
      expect(await ledger.acquire()).toBe(true);
      const tick = { bot: parent, at, revision: "a".repeat(64) };
      let now = at + 120_000;
      let scope = tick;
      let enabled = true;
      let visits = 0;
      const input = {
        ledger,
        tick,
        current: () => scope,
        enabled: () => enabled,
        now: () => now,
        job: {
          name,
          cron: "* * * * *",
          async execute(renew: () => Promise<boolean>) {
            for (let i = 0; i < 61; i++) {
              now += 5000;
              if (await renew()) visits++;
            }
            scope = { ...tick, revision: "b".repeat(64) };
            expect(await renew()).toBe(false);
            scope = tick;
            enabled = false;
            expect(await renew()).toBe(false);
            enabled = true;
            now = at + 30 * 60_000;
            expect(await renew()).toBe(false);
            return Result.ok();
          },
        },
      };
      expect(await dispatchSchedule(input)).toBe("skipped");
      now = at + 60_000;
      expect(await dispatchSchedule(input)).toBe("confirmed");
      now = at + 61_000;
      expect(await dispatchSchedule(input)).toBe("skipped");
      expect(visits).toBe(61);
      await ledger.release();
    },
  );
}

redisTest("community leases leave other clients alone and honor pre-move receipts", async () => {
  await using box = fixture();
  const first = new Ledger(box.redis, box.namespace);
  const next = new Ledger(box.redis, box.namespace);
  const prefix = "{" + box.namespace + "}:";
  await box.redis.set(box.lease, "other", "EX", 30);
  const slot = slotKey("photos", at);
  const key = prefix + "pending:done:state:" + slot;
  await box.redis.set(key, "confirmed", "EX", 30);
  expect(await first.acquire()).toBe(true);
  expect(await next.acquire()).toBe(false);
  expect(await first.cas(slot, undefined, "claimed", 30)).toBe(false);
  expect(await first.read(slot)).toBe("confirmed");
  await box.redis.expire(prefix + "community:writer", 0);
  expect(await next.acquire()).toBe(true);
  expect(await first.renew()).toBe(false);
  expect(await first.cas("command:1", undefined, "claimed", 30)).toBe(false);
  await first.release();
  expect(await next.renew()).toBe(true);
  expect(await next.cas("command:1", undefined, "claimed", 30)).toBe(true);
  await next.release();
  expect(await box.redis.get(box.lease)).toBe("other");
  expect(await box.redis.get(key)).toBe("confirmed");
});
