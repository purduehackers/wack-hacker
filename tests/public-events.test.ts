/** @fileoverview Only a public event can cross from the PH events site into a Discord session. */
import { beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import cms from "../agent/connections/cms.ts";
import publicEvents, { nextHackNight } from "../agent/tools/public_events.ts";
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";
import { discordAuth } from "../shared/access.ts";
import { wireNull } from "../shared/wire.ts";
import { pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
beforeEach(() => {
  delete process.env.CMS_MCP_TOKEN;
  process.env.ORGANIZER_CHANNEL_IDS = "";
});

const current = discordAuth({ ...pilot, organizer: false });
const auth = { current, initiator: current };
const session = { id: "feed", auth };
const now = new Date("2027-01-10T00:00:00.000Z");
const record = {
  name: "Hack Night 7.13",
  slug: "7.13",
  eventType: "hack-night" as const,
  start: "2027-01-16T01:00:00.000Z",
  published: true as const,
  location_name: "HIVE",
};
const feed = { docs: [{ ...record, staff: "private", source: "wrong link", id: 42 }] };
const failure = { error: "Couldn't verify the next published Hack Night on the events website." };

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

test("Eve offers exactly one public events source and prefers the scoped CMS connection", async () => {
  const discover = dynamicEvaluate(publicEvents);
  const ctx = context();
  expect(await discover(ctx)).toMatchObject({
    availableInSubagents: false,
    annotations: { readOnlyHint: true },
  });
  expect(await dynamicEvaluate(cms)(ctx)).toBe(wireNull);
  process.env.CMS_MCP_TOKEN = "configured";
  expect(await discover(ctx)).toBe(wireNull);
  expect(await dynamicEvaluate(cms)(ctx)).not.toBe(wireNull);
  process.env.CMS_MCP_URL = "https://cms.example.org/events?token=invalid";
  expect(await discover(ctx)).not.toBe(wireNull);
  expect(await dynamicEvaluate(cms)(ctx)).toBe(wireNull);
});

test("the public read passes no user input or credentials and returns only published details", async () => {
  const requests: { url: string; options: RequestInit }[] = [];
  const result = await nextHackNight(
    session,
    AbortSignal.timeout(2000),
    now,
    async (url, options) => {
      requests.push({ url, options });
      return Response.json(feed);
    },
  );
  expect(result).toEqual({
    ...record,
    source: "https://events.purduehackers.com/events/hack-night/7.13",
  });
  expect(requests).toHaveLength(1);
  const call = requests[0];
  if (!call) return panic("Expected events website lookup");
  expect(call.options).toEqual({
    method: "GET",
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal: expect.any(AbortSignal),
  });
  const url = URL.parse(call.url);
  expect(url?.origin).toBe("https://events.purduehackers.com");
  expect(url?.pathname).toBe("/api/events");
  expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
    limit: "1",
    depth: "0",
    sort: "start",
    "where[start][greater_than]": now.toISOString(),
    "where[eventType][equals]": "hack-night",
    "select[name]": "true",
    "select[slug]": "true",
    "select[published]": "true",
    "select[eventType]": "true",
    "select[start]": "true",
    "select[location_name]": "true",
  });
});

test("stale records, website errors and unrelated data cannot establish a Hack Night", async () => {
  const invalid = [
    { published: false },
    { eventType: "workshop" },
    { start: now.toISOString() },
    { slug: ".." },
    { slug: "../admin" },
    { start: "not a date" },
    { name: "" },
  ];
  for (const response of [
    Response.json(feed, { status: 403 }),
    Response.json({ docs: [] }),
    Response.json({ docs: [record, record] }),
    Response.json({ ...feed, text: "x".repeat(8000) }),
    new Response(JSON.stringify(feed)),
    new Response("broken", { headers: { "Content-Type": "application/json" } }),
    ...invalid.map((change) => Response.json({ docs: [{ ...record, ...change }] })),
  ])
    expect(
      await nextHackNight(session, AbortSignal.timeout(2000), now, async () => response),
    ).toEqual(failure);
});

test("discovery and execution reject mixed or stale credentials, schedules and revoked reads", async () => {
  const controller = new AbortController();
  const read = async () => panic("Unexpected website lookup");
  const ctx = context();
  const discover = dynamicEvaluate(publicEvents);
  for (const caller of [
    { ...session, auth: { ...auth, steeredBy: [current] } },
    { ...session, auth: { ...auth, current: wireNull } },
    { ...session, schedule: { definition: "weekly" } },
  ]) {
    expect(await discover({ ...ctx, session: caller })).toBe(wireNull);
    expect(await nextHackNight(caller, controller.signal, now, read)).toEqual(failure);
  }
  expect(await nextHackNight(session, AbortSignal.abort(), now, read)).toEqual(failure);
  const result = await nextHackNight(session, controller.signal, now, async () => {
    process.env.DISCORD_CHANNEL_IDS = "";
    return Response.json(feed);
  });
  expect(result).toEqual(failure);
  expect(await discover(ctx)).toBe(wireNull);
  expect(await nextHackNight(session, controller.signal, now, read)).toEqual(failure);
});
