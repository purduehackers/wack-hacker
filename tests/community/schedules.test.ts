/** @fileoverview Connect the Eve minute producer to a real local Redis store and the leased writer. */
import { expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { Client, Events, SnowflakeUtil } from "discord.js";

import schedule from "../../agent/schedules/community.ts";
import { dispatchSchedule, slotKey } from "../../gateway/community/framework/schedules.ts";
import * as workflows from "../../gateway/community/registry.ts";
import { Community, hasTick } from "../../gateway/community/runtime.ts";
import { GatewayDrain } from "../../gateway/index.ts";
import { Ledger } from "../../gateway/ledger.ts";
import { settings } from "../../gateway/settings.ts";
import { minute, tickKey, tickScope } from "../../shared/community-tick.ts";
import { fixture } from "../machines/redis.ts";

const redisTest = test.skipIf(!process.env.REDIS_TEST_URL);
const at = Date.parse("2027-01-16T04:58:00Z");
const parent = "100000000000000002";
const scheduled = {
  to: () => panic("The clock cannot send to Discord"),
  waitUntil: () => panic("The clock must finish the Redis write"),
  appAuth: {
    authenticator: "app",
    principalType: "runtime",
    principalId: "eve:app",
    attributes: {},
  },
} as const;

function setup(cleanup: DisposableStack) {
  const config = {
    DISCORD_BOT_CLIENT_ID: SnowflakeUtil.generate().toString(),
    DISCORD_CHANNEL_IDS: parent,
    ORGANIZER_CHANNEL_IDS: "",
    WACK_GATEWAY_ENABLED: "1",
    WACK_CHANNEL_POLICY: "{}",
    WACK_CONVERSATION: "{}",
    KV_REST_API_URL: "https://local-fixture.upstash.io",
    KV_REST_API_TOKEN: "test-only",
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    cleanup.defer(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const clock = spyOn(Date, "now").mockReturnValue(at + 14_000);
  cleanup.defer(() => clock.mockRestore());
  const init = tickScope() ?? panic("Expected a configured gateway");
  return { config, clock, tick: { ...init, at } };
}

test.serial("only Eve can send an expiring wakeup with no user or job data", async () => {
  using cleanup = new DisposableStack();
  const { tick } = setup(cleanup);
  const read = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ result: "OK" }));
  cleanup.defer(() => read.mockRestore());
  expect(schedule.timezone).toBe("America/Indiana/Indianapolis");
  expect(schedule.cron).toBe("* * * * *");
  await schedule.run({
    ...scheduled,
    appAuth: {
      authenticator: "discord",
      principalId: parent,
      principalType: "user",
      attributes: {},
    },
  });
  expect(read).not.toHaveBeenCalled();
  await schedule.run(scheduled);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    body: JSON.stringify(["SET", tickKey(tick), JSON.stringify(tick), "EX", 180, "NX"]),
    headers: { authorization: "Bearer test-only", "content-type": "application/json" },
    redirect: "error",
  });
  for (const forbidden of [
    "https://upstash.io.example.org/",
    "http://other.upstash.io/",
    "https://other.upstash.io/leak",
    "https://user@example.upstash.io",
  ]) {
    process.env.KV_REST_API_URL = forbidden;
    await schedule.run(scheduled);
  }
  expect(read).toHaveBeenCalledTimes(1);
  process.env.WACK_GATEWAY_ENABLED = "0";
  expect(tickScope()).toBeUndefined();
  expect(minute(at + 59_999)).toBe(at);
});

redisTest(
  "a delayed minute reaches the current writer once and cannot cross a policy change",
  async () => {
    using cleanup = new DisposableStack();
    const { config, clock, tick } = setup(cleanup);
    await using box = fixture();
    const key = tickKey(tick);
    await using _remove = {
      async [Symbol.asyncDispose]() {
        await box.redis.del(key);
      },
    };
    for (const row of [
      "malformed",
      JSON.stringify({ ...tick, source: parent }),
      JSON.stringify({ ...tick, bot: parent }),
      JSON.stringify({ ...tick, at: tick.at + 60_000 }),
    ]) {
      await box.redis.set(key, row);
      expect(await hasTick(box.redis, tick)).toBe(false);
    }
    await box.redis.set(key, JSON.stringify(tick));
    expect(await hasTick(box.redis, tick)).toBe(true);
    const gateway = settings.parse({
      ...config,
      DISCORD_BOT_TOKEN: "test-only",
      REDIS_URL: box.url,
      AGENT_URL: "http://127.0.0.1:3000",
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
    });
    const client = new Client<true>({ intents: [] });
    await using _close = {
      async [Symbol.asyncDispose]() {
        await client.destroy();
      },
    };
    Object.assign(client, { user: { id: tick.bot } });
    const deliveries: string[] = [];
    const registry = spyOn(workflows, "registry").mockReturnValue({
      commands: [],
      events: [],
      schedules: [
        {
          name: "photos",
          cron: "58 23 * * 5",
          async run({ renew }) {
            if (await renew()) deliveries.push("Friday");
            return Result.ok();
          },
        },
      ],
    });
    cleanup.defer(() => registry.mockRestore());
    const tasks = new GatewayDrain();
    const writer = new Ledger(box.redis, box.namespace);
    expect(await writer.acquire()).toBe(true);
    const runtime = new Community(client, gateway, writer, box.redis, tasks);
    runtime.listen();
    runtime.listen();
    expect(client.listenerCount(Events.InteractionCreate)).toBe(1);
    clock.mockReturnValue(at + 75_000);
    await Promise.all([runtime.tick(), runtime.tick()]);
    const receipt = slotKey("photos", at);
    for (let retry = 0; retry < 100 && (await writer.read(receipt)) !== "confirmed"; retry++)
      await Bun.sleep(5);
    expect(await writer.read(receipt)).toBe("confirmed");
    expect(deliveries).toEqual(["Friday"]);
    process.env.WACK_CONVERSATION = JSON.stringify({ [parent]: "off" });
    expect(tickScope()?.revision).not.toBe(tick.revision);
    await runtime.tick();
    expect(deliveries).toEqual(["Friday"]);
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
