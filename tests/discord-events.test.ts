/** @fileoverview The pilot's credential must remain on Discord even when the session lacks MCP access. */
import { beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import discord, { discordEventReceipt } from "../agent/connections/discord.ts";
import discordEvents, { discordHackNight } from "../agent/tools/discord_events.ts";
import publicEvents from "../agent/tools/public_events.ts";
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";
import { discordAuth, guildId } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";
import { pilot, bot, organizer, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
beforeEach(() => {
  process.env.DISCORD_BOT_TOKEN = "pilot-fixture";
  process.env.ORGANIZER_CHANNEL_IDS = "";
});

const current = discordAuth({ ...pilot, organizer: false });
const auth = { current, initiator: current };
const session = { id: "discord-calendar", auth };
const now = new Date("2027-01-10T00:00:00.000Z");
const event = {
  id: "100000000000000005",
  guild_id: guildId,
  name: "Hack Night 7.13",
  scheduled_start_time: "2027-01-16T01:00:00.000Z",
} as const;
const listing = {
  ...event,
  channel_id: wireNull,
  entity_type: 3,
  entity_id: wireNull,
  privacy_level: 2,
  status: 1,
};
const failure = { error: "Couldn't verify the Discord event schedule." };
const source = "https://discord.com/events/" + guildId + "/" + event.id;

function context(): DynamicContext {
  return {
    session,
    view: emptySessionView(),
    model: { id: "test" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now,
    messages: async () => [],
    memo: async () => panic("Unexpected memo"),
    getSandbox: async () => panic("Unexpected sandbox"),
  };
}

function membership(id = bot) {
  const guild = "/guilds/" + guildId;
  const records = new Map<string, unknown>([
    ["/users/@me", { id, bot: true }],
    [guild + "/roles", [{ id: guildId, permissions: "1024" }]],
    [guild + "/members/" + pilot.owner, { user: { id: pilot.owner }, roles: [] }],
    [
      "/channels/" + pilot.parent,
      { id: pilot.parent, type: 0, guild_id: guildId, permission_overwrites: [] },
    ],
    [
      "/channels/" + pilot.thread,
      { id: pilot.thread, type: 11, guild_id: guildId, parent_id: pilot.parent },
    ],
  ]);
  return async (path: string) => records.get(path);
}

test("website, restricted MCP and projected public Discord listings keep independent access gates", async () => {
  const discover = dynamicEvaluate(discordEvents);
  const website = dynamicEvaluate(publicEvents);
  const mcp = dynamicEvaluate(discord);
  const ctx = context();
  expect(await discover(ctx)).toMatchObject({
    availableInSubagents: false,
    annotations: { readOnlyHint: true },
  });
  expect(await mcp(ctx)).toBe(wireNull);
  expect(await website(ctx)).toBe(wireNull);
  delete process.env.CMS_MCP_TOKEN;
  expect(await website(ctx)).not.toBe(wireNull);
  expect(await discover(ctx)).not.toBe(wireNull);
  delete process.env.DISCORD_BOT_TOKEN;
  expect(await discover(ctx)).toBe(wireNull);
  expect(await website(ctx)).not.toBe(wireNull);
  process.env.DISCORD_BOT_TOKEN = "pilot-fixture";
  process.env.ORGANIZER_CHANNEL_IDS = pilot.parent;
  const privateRoom = {
    ...ctx,
    session: { ...session, auth: { current: organizer, initiator: organizer } },
  };
  expect(await mcp(privateRoom)).not.toBe(wireNull);
  expect(await discover(privateRoom)).toBe(wireNull);
  delete process.env.DISCORD_MCP_TOKEN;
  expect(await discover(privateRoom)).not.toBe(wireNull);
  expect(await mcp(privateRoom)).toBe(wireNull);
});

test("only Discord receives the bot credential and only the public event projection reaches Eve", async () => {
  const requests: { url: string; options: RequestInit }[] = [];
  const result = await discordHackNight(session, AbortSignal.timeout(2000), now, {
    membership: membership(),
    schedule: async (url, options) => {
      requests.push({ url, options });
      return Response.json([
        { ...listing, id: pilot.parent, scheduled_start_time: "2027-01-17T01:00:00.000Z" },
        {
          ...listing,
          name: "Hack Night 7.13 @everyone",
          creator: { id: pilot.owner },
          entity_metadata: { location: "private" },
          description: "private",
          user_count: 99,
          source: "private",
        },
        {
          ...listing,
          id: pilot.thread,
          scheduled_start_time: "2027-01-11T01:00:00.000Z",
          entity_type: 2,
          channel_id: pilot.parent,
        },
      ]);
    },
  });
  expect(requests).toEqual([
    {
      url: "https://discord.com/api/v10/guilds/772576325897945119/scheduled-events?with_user_count=false",
      options: {
        method: "GET",
        headers: { authorization: "Bot pilot-fixture" },
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: expect.any(AbortSignal),
      },
    },
  ]);
  expect(result).toEqual({ events: [{ ...event, source }] });
  expect(discordEventReceipt.safeParse(result).success).toBe(true);
  for (const forged of [
    { ...event, source: "wrong" },
    { ...event, source, description: "private" },
    { ...event, source, guild_id: pilot.parent },
  ])
    expect(discordEventReceipt.safeParse({ events: [forged] }).success).toBe(false);
});

test("an empty public calendar is distinct from a revoked, malformed or oversized Discord response", async () => {
  const hidden = [
    { entity_type: 1 },
    { entity_type: 2 },
    { channel_id: pilot.parent },
    { entity_id: pilot.thread },
    { name: "not Hack Night" },
    { status: 2 },
    { status: 3 },
    { status: 4 },
    { scheduled_start_time: now.toISOString() },
  ];
  const read = async (response: Response) =>
    discordHackNight(session, AbortSignal.timeout(2000), now, {
      membership: membership(),
      schedule: async () => response,
    });
  expect(await read(Response.json(hidden.map((change) => ({ ...listing, ...change }))))).toEqual({
    events: [],
  });
  for (const response of [
    Response.json([listing], { status: 401 }),
    Response.json([listing], { status: 302 }),
    Response.json({ events: [listing] }),
    Response.json([{ ...listing, description: "x".repeat(256_000) }]),
    Response.json([{ ...listing, privacy_level: 1 }]),
    Response.json([listing, { ...listing, guild_id: pilot.parent }]),
    Response.json([{ ...listing, scheduled_start_time: "unknown" }]),
    new Response(JSON.stringify([listing])),
  ])
    expect(await read(response)).toEqual(failure);
});

test("role changes, credential changes, steering, cancellation and schedules cannot dispatch", async () => {
  const ctx = context();
  const discover = dynamicEvaluate(discordEvents);
  let attempts = 0;
  const reader = {
    membership: membership(),
    schedule: async () => {
      attempts += 1;
      return Response.json([listing]);
    },
  };
  for (const caller of [
    { ...session, auth: { ...auth, current: wireNull } },
    { ...session, auth: { ...auth, steeredBy: [current] } },
    { ...session, schedule: { definition: "weekly" } },
  ]) {
    expect(await discover({ ...ctx, session: caller })).toBe(wireNull);
    expect(await discordHackNight(caller, AbortSignal.timeout(2000), now, reader)).toEqual(failure);
  }
  expect(await discordHackNight(session, AbortSignal.abort(), now, reader)).toEqual(failure);
  for (const check of [
    membership(pilot.owner),
    async () => ({}),
    async (path: string) => {
      process.env.DISCORD_BOT_TOKEN = "rotated-fixture";
      return reader.membership(path);
    },
  ])
    expect(
      await discordHackNight(session, AbortSignal.timeout(2000), now, {
        ...reader,
        membership: check,
      }),
    ).toEqual(failure);
  expect(attempts).toBe(0);
  const revoked = await discordHackNight(session, AbortSignal.timeout(2000), now, {
    ...reader,
    schedule: async () => {
      process.env.DISCORD_CHANNEL_IDS = "";
      return Response.json([listing]);
    },
  });
  expect(revoked).toEqual(failure);
});
