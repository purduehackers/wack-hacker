/** @fileoverview Exercise the Eve MCP transport against one fake Discord endpoint. */
import { beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";

import channel, { calendarAuth } from "../agent/channels/mcp.ts";
import { discordConfigured } from "../agent/connections/discord.ts";
import { calendarPrincipal, calendarRoute, calendarUnavailable } from "../agent/lib/calendar.ts";
import { listEvents } from "../agent/tools/list_events.ts";
import { guildId } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
beforeEach(() => {
  process.env.DISCORD_BOT_TOKEN = "pilot-fixture";
});

const input = { guild_id: guildId, with_user_count: false };
const principal = { current: calendarPrincipal, initiator: calendarPrincipal };
const service = { id: "calendar", auth: principal };
const event = {
  id: "100000000000000005",
  guild_id: guildId,
  name: "Hack Night 7.13",
  scheduled_start_time: "2027-01-16T01:00:00.000Z",
  scheduled_end_time: "2027-01-16T05:00:00.000Z",
  entity_metadata: { location: "Town Hall" },
  channel_id: wireNull,
  entity_type: 3,
  status: 1,
} as const;
const listing = {
  ...event,
  privacy_level: 2,
  entity_id: wireNull,
  creator: { id: pilot.owner },
  user_count: 42,
  description: "secret",
};
const endpoint = "https://wack-eve-pilot.vercel.app" + calendarRoute;
const token = "a".repeat(64);

function unexpected(): never {
  return panic("The calendar reader must never invoke the agent, open a session or use a skill.");
}

test("the dedicated route requires a fresh bearer and strips hidden records before returning results", async () => {
  expect(channel.routes.map((route) => route.path)).toEqual([
    calendarRoute,
    calendarRoute,
    calendarRoute,
  ]);
  expect(calendarAuth(new Request(endpoint, { headers: { authorization: "Bearer wrong" } }))).toBe(
    wireNull,
  );
  const output = await listEvents(
    input,
    service,
    AbortSignal.timeout(2000),
    async (path) => path === "/users/@me" && { id: bot, bot: true },
    async (url, options) => {
      expect(url).toBe(
        "https://discord.com/api/v10/guilds/" + guildId + "/scheduled-events?with_user_count=false",
      );
      expect(options.headers).toEqual({ authorization: "Bot pilot-fixture" });
      expect(options.redirect).toBe("error");
      return Response.json([
        listing,
        { ...listing, name: "Private meeting" },
        { ...listing, entity_type: 2, channel_id: pilot.parent },
      ]);
    },
  );
  expect(output).toEqual({ events: [event] });
});

test("malformed or stale private feeds cannot provide evidence", async () => {
  for (const response of [
    Response.json([listing], { status: 401 }),
    Response.json([{ ...listing, privacy_level: 1 }]),
    Response.json([{ ...listing, entity_id: pilot.parent }]),
    Response.json([{ ...listing, guild_id: pilot.parent }]),
    Response.json([{ ...listing, description: "x".repeat(256_000) }]),
  ]) {
    const result = await listEvents(
      input,
      service,
      AbortSignal.timeout(2000),
      async () => ({ id: bot, bot: true }),
      async () => response,
    );
    expect(result).toEqual(calendarUnavailable);
  }
});

test("calendar credentials cannot authorize another origin or reuse a bot token", () => {
  const probe = new Request(endpoint, { headers: { authorization: "Bearer " + token } });
  expect(calendarAuth(probe)).toEqual(calendarPrincipal);
  expect(calendarAuth(new Request(endpoint))).toBe(wireNull);
  for (const change of [
    { DISCORD_MCP_URL: endpoint + "?forward=1" },
    { DISCORD_MCP_URL: "https://discord.purduehackers.com/mcp" },
    { DISCORD_BOT_TOKEN: token },
    { DISCORD_MCP_TOKEN: "short" },
  ]) {
    Object.assign(
      process.env,
      { DISCORD_MCP_URL: endpoint, DISCORD_BOT_TOKEN: "pilot-fixture" },
      change,
    );
    expect(discordConfigured()).toBe(false);
    expect(calendarAuth(probe)).toBe(wireNull);
  }
});

test("a member, changed arguments, credential rotation and a revoked application stop discovery", async () => {
  const signal = AbortSignal.timeout(2000);
  for (const caller of [
    { ...service, auth: { current: organizer, initiator: organizer } },
    { ...service, auth: { ...principal, steeredBy: [organizer] } },
    { ...service, auth: { ...principal, initiator: organizer } },
    { ...service, schedule: { definition: "weekly" } },
  ])
    expect(await listEvents(input, caller, signal, unexpected, unexpected)).toEqual(
      calendarUnavailable,
    );
  for (const args of [
    {},
    { ...input, channel_id: pilot.parent },
    { ...input, with_user_count: true },
    { ...input, guild_id: pilot.parent },
  ])
    expect(await listEvents(args, service, signal, unexpected, unexpected)).toEqual(
      calendarUnavailable,
    );
  for (const identity of [
    async () => ({ id: pilot.owner, bot: true }),
    async () => {
      process.env.DISCORD_MCP_TOKEN = "b".repeat(64);
      return { id: bot, bot: true };
    },
  ])
    expect(await listEvents(input, service, signal, identity, unexpected)).toEqual(
      calendarUnavailable,
    );
});
