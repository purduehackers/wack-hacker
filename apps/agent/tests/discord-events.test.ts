/** @fileoverview Only the public calendar projection reaches the model. */

import { beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import discordEvents from "../agent/connections/discord.ts";
import { publicCalendar, discordEventReceipt } from "../agent/lib/calendar.ts";
import publicEvents from "../agent/tools/public_events.ts";
import { discordAuth, guildId } from "../lib/access.ts";
import { wireNull } from "../lib/wire.ts";
import { pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
beforeEach(() => {
  process.env.DISCORD_BOT_TOKEN = "pilot-fixture";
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

test("website and Discord listings use independent credentials", async () => {
  const discover = dynamicEvaluate(discordEvents);
  const website = dynamicEvaluate(publicEvents);
  const ctx = context();
  expect(await discover(ctx)).toMatchObject({
    tools: { allow: ["fetch_messages", "get_message", "list_events", "search_messages"] },
  });
  expect(await website(ctx)).toBe(wireNull);
  delete process.env.CMS_MCP_TOKEN;
  expect(await website(ctx)).not.toBe(wireNull);
  expect(await discover(ctx)).not.toBe(wireNull);
  delete process.env.DISCORD_BOT_TOKEN;
  expect(await discover(ctx)).toBe(wireNull);
  expect(await website(ctx)).not.toBe(wireNull);
});

test("the public MCP projection keeps full public titles and omits restricted events and metadata", () => {
  const result = publicCalendar(
    {
      events: [
        {
          ...listing,
          id: pilot.parent,
          name: "Demo Day",
          scheduled_start_time: "2027-01-17T01:00:00.000Z",
        },
        {
          ...listing,
          name: "Hack Night 7.13 • Build a bot",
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
      ],
    },
    now,
  );
  expect(result).toEqual({
    events: [
      {
        ...event,
        id: pilot.parent,
        name: "Demo Day",
        scheduled_start_time: "2027-01-17T01:00:00.000Z",
        source: "https://discord.com/events/" + guildId + "/" + pilot.parent,
      },
      { ...event, name: "Hack Night 7.13 • Build a bot", source },
    ],
  });
  expect(discordEventReceipt.safeParse(result).success).toBe(true);
  for (const forged of [
    { ...event, source: "wrong" },
    { ...event, source, description: "private" },
    { ...event, source, guild_id: pilot.parent },
  ])
    expect(discordEventReceipt.safeParse({ events: [forged] }).success).toBe(false);
});

test("distinguish an empty calendar from missing, malformed or foreign MCP results", () => {
  expect(
    publicCalendar(
      {
        events: [
          { ...listing, channel_id: pilot.parent },
          { ...listing, status: 2 },
          { ...listing, status: 4 },
        ],
      },
      now,
    ),
  ).toEqual({ events: [] });
  for (const output of [
    undefined,
    [listing],
    { events: [{ ...listing, guild_id: pilot.parent }] },
    { events: [{ ...listing, scheduled_start_time: "unknown" }] },
  ])
    expect(publicCalendar(output, now)).toEqual(failure);
});
