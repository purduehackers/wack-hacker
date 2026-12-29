/** @fileoverview Exercise audience transitions and the pilot dashboard without a live gateway. */
import { afterEach, beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, Client } from "discord.js";

import { guildId, organizerRole } from "../../shared/access.ts";
import type { CommunityContext } from "./config.ts";
import { redisClient } from "./core/redis/client.ts";
import { hackNight, hackNightSettings } from "./hack.ts";
import { pilotDashboard } from "./integrations/dashboard.ts";

const parent = "1463772489380401310";
const bot = "1587315053214965762";
const services = "809628659253248000";
const environment = {
  WACK_HACK_NIGHT_CHANNEL_ID: parent,
  WACK_HACK_NIGHT_PING_ROLE_ID: "100000000000000001",
  WACK_HACK_NIGHT_GUILD_SYNC: "1",
  WACK_RSVP_EVENT_IDS: "",
  PAYLOAD_CMS_API_KEY: "test",
};
const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
beforeEach(() => {
  Object.assign(process.env, environment);
});
afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fixture(restricted = true) {
  const client = new Client<true>({ intents: [] });
  const socket = new RedisClient("redis://127.0.0.1:1");
  const posted: string[] = [];
  const status = { restricted, lease: true, unrelated: false };
  const entries = [
    { id: guildId, type: 0, deny: { bitfield: 1024n }, allow: { bitfield: 0n } },
    ...[organizerRole, services].map((id) => ({
      id,
      type: 0,
      deny: { bitfield: 0n },
      allow: { bitfield: 1024n },
    })),
  ];
  Object.assign(client, { user: { id: bot } });
  Object.assign(client.channels, {
    async fetch() {
      const extras = status.unrelated
        ? [
            {
              id: "100000000000000009",
              type: 1,
              deny: { bitfield: 0n },
              allow: { bitfield: 1024n },
            },
          ]
        : [];
      return {
        id: parent,
        type: ChannelType.GuildText,
        guildId,
        guild: { roles: { fetch: async () => [{ id: services, permissions: { bitfield: 0n } }] } },
        permissionsFor: () => ({ has: () => !status.restricted }),
        permissionOverwrites: { cache: status.restricted ? [...entries, ...extras] : [] },
      };
    },
  });
  const context: CommunityContext = {
    client,
    config: {
      DISCORD_CHANNEL_IDS: [parent],
      ORGANIZER_CHANNEL_IDS: restricted ? [parent] : [],
      WACK_CHANNEL_POLICY: {
        [parent]: {
          environment: restricted ? "organizer" : "project",
          initiative: "assist",
          memory: "review",
          capabilities: restricted ? ["public.create", "organization.write"] : ["public.create"],
          dailyBudget: 1,
          cooldownSeconds: 60,
        },
      },
      DISCORD_BOT_CLIENT_ID: bot,
      DISCORD_BOT_TOKEN: "test",
      AGENT_URL: "http://127.0.0.1:3000",
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
      REDIS_URL: "redis://127.0.0.1:1",
    },
    redis: {
      ...redisClient(socket),
      set: async (key, value) => {
        posted.push(key + ":" + String(value));
        return "OK";
      },
    },
    reporter: { emit() {}, captureDefect() {} },
    renew: async () => status.lease,
  };
  return {
    context,
    status,
    posted,
    async [Symbol.asyncDispose]() {
      await client.destroy();
      socket.close();
    },
  };
}

test("a private rehearsal cannot export photos, ping subscribers or own the guild calendar", async () => {
  await using box = fixture();
  const target = hackNightSettings(box.context) ?? panic("rehearsal unavailable");
  expect(target.archive).toBe(false);
  expect(target.pingRoleId).toBeUndefined();
  expect(target.sync).toBe(false);
  expect(await target.canArchive()).toBe(false);
  const registry = hackNight(box.context);
  expect(registry.events).toHaveLength(0);
  expect(registry.schedules.map((item) => item.name)).toEqual([
    "hack-night-photography-thread",
    "hack-night-countdown",
    "hack-night-cleanup",
  ]);
  expect(await target.renew()).toBe(true);
  box.status.unrelated = true;
  expect(await target.renew()).toBe(false);
  box.status.unrelated = false;
  box.status.restricted = false;
  expect(await target.renew()).toBe(false);
});

test("the isolated version requires the current writer and eligible Discord audience", async () => {
  await using box = fixture();
  const target = hackNightSettings(box.context) ?? panic("rehearsal unavailable");
  const dashboard = pilotDashboard(box.context, target);
  expect(dashboard.pilot).toBe(true);
  expect((await dashboard.setVersion("8.1")).isOk()).toBe(true);
  expect((await dashboard.setVersion("8.2", async () => false)).isErr()).toBe(true);
  box.status.lease = false;
  expect((await dashboard.setVersion("8.2")).isErr()).toBe(true);
  expect(box.posted).toEqual(["hack-night:pilot:" + bot + ":" + parent + ":8.1"]);
});

test("channel assignments must match the allowlist and live rollout", async () => {
  await using box = fixture();
  process.env.WACK_HACK_NIGHT_CHANNEL_ID = services;
  expect(hackNight(box.context)).toEqual({ events: [], schedules: [] });
  process.env.WACK_HACK_NIGHT_CHANNEL_ID = parent;
  box.context.config.WACK_CONVERSATION = { [parent]: "shadow" };
  expect(hackNightSettings(box.context)).toBeUndefined();
  delete box.context.config.WACK_CONVERSATION;
  delete box.context.config.WACK_CHANNEL_POLICY;
  expect(hackNightSettings(box.context)).toBeUndefined();
});

test("a public gallery requires a live audience and an independent guild sync grant", async () => {
  await using box = fixture(false);
  const ready = hackNight(box.context);
  expect(ready.events.map((item) => item.name)).toContain("rsvp-reminder");
  expect(ready.events.map((item) => item.name)).toContain("image-drop-upload");
  expect(ready.schedules.map((item) => item.name)).toContain("website-event-sync");
  delete process.env.WACK_HACK_NIGHT_GUILD_SYNC;
  process.env.WACK_HACK_NIGHT_PING_ROLE_ID = guildId;
  const scoped = hackNight(box.context);
  expect(scoped.events.map((item) => item.name)).not.toContain("rsvp-reminder");
  expect(scoped.schedules.map((item) => item.name)).not.toContain("website-event-sync");
  const target = hackNightSettings(box.context) ?? panic("no public gallery");
  expect(target.pingRoleId).toBeUndefined();
  expect(await target.canArchive()).toBe(true);
  box.status.restricted = true;
  expect(await target.canArchive()).toBe(false);
});
