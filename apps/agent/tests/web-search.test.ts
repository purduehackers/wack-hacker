/** @fileoverview Search may use public evidence only after a current, independent audience check. */

import { expect, test } from "bun:test";

import { panic } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import { discoverSearch, publicLookup } from "../agent/connections/exa.ts";
import { discordAuth, guildId, organizerRole } from "../lib/access.ts";
import { publicQuery, searchEvidence } from "../lib/search.ts";
import { wireNull } from "../lib/wire.ts";
import { pilot, bot, organizer, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

const current = discordAuth({ ...pilot, organizer: false });
const auth = { current, initiator: current };
const session = { id: "public-web", auth };
const guild = "/guilds/" + guildId;
const channel = "/channels/" + pilot.parent;
const history = String((1n << 10n) | (1n << 16n));

function context(signal = AbortSignal.timeout(2000)): DynamicContext {
  return {
    session,
    view: emptySessionView(),
    model: { id: "meta/muse-ember-1.1" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: { id: "research", status: "running", input: [] },
    now: new Date("2027-01-10T00:00:00.000Z"),
    messages: async () => panic("No Discord quotes should enter the discovery check"),
    memo: async (_, run) => run({ abortSignal: signal, idempotencyKey: "current" }),
    getSandbox: async () => panic("Unexpected sandbox"),
  };
}

function room() {
  return new Map<string, unknown>([
    ["/users/@me", { id: bot, bot: true }],
    [guild + "/roles", [{ id: guildId, permissions: history }]],
    [guild + "/members/" + pilot.owner, { user: { id: pilot.owner }, roles: [] }],
    [channel, { id: pilot.parent, type: 0, guild_id: guildId, permission_overwrites: [] }],
    [
      "/channels/" + pilot.thread,
      { id: pilot.thread, type: 11, guild_id: guildId, parent_id: pilot.parent },
    ],
  ]);
}

test("Eve discovers native Exa search in an eligible public thread", async () => {
  const fixture = room();
  const reads: string[] = [];
  const tool = await discoverSearch(context(), async (path) => {
    reads.push(path);
    return fixture.get(path);
  });
  expect(tool).toBe(true);
  expect(reads.toSorted()).toEqual([...fixture.keys()].sort());
});

test("a revoked permission or lost rollout blocks search, including in flight", async () => {
  for (const key of room().keys()) {
    const fixture = room();
    fixture.delete(key);
    expect(await discoverSearch(context(), async (path) => fixture.get(path))).toBe(false);
  }
  const fixture = room();
  fixture.set(guild + "/roles", [{ id: guildId, permissions: "0" }]);
  expect(await discoverSearch(context(), async (path) => fixture.get(path))).toBe(false);
  fixture.set(guild + "/roles", [{ id: guildId, permissions: history }]);
  expect(
    await discoverSearch(context(), async (path) => {
      process.env.DISCORD_CHANNEL_IDS = pilot.owner;
      return fixture.get(path);
    }),
  ).toBe(false);
});

test("server-side search never opens to scheduled, steered or delegated work", async () => {
  const ctx = context();
  const parent = {
    sessionId: "s",
    rootSessionId: "root",
    turn: { id: "t", sequence: 1 },
    callId: "call",
  };
  const unavailable = async () => panic("Discovery must refuse before a Discord read");
  for (const input of [
    { ...session, schedule: { definition: "weekly" } },
    { ...session, parent },
    { ...session, auth: { ...auth, steeredBy: [organizer] } },
    { ...session, auth: { ...auth, initiator: organizer } },
  ])
    expect(await discoverSearch({ ...ctx, session: input, memo: unavailable })).toBe(false);
  expect(await discoverSearch({ ...ctx, turn: wireNull, memo: unavailable })).toBe(false);
  expect(await discoverSearch(context(AbortSignal.abort()), unavailable)).toBe(false);
  process.env.DISCORD_CHANNEL_IDS = pilot.owner;
  expect(await discoverSearch({ ...ctx, memo: unavailable })).toBe(false);
  expect(
    await discoverSearch({
      ...ctx,
      session: { ...session, auth: { current: organizer, initiator: organizer } },
      memo: unavailable,
    }),
  ).toBe(false);
});

const privateSession = { ...session, auth: { current: organizer, initiator: organizer } };
const metadata = {
  source: "100000000000000006",
  request: "search the web for Purdue Hackers event calendar",
  evidence: "Never send this private evidence.",
};

test("an organizer can research a question without a command or forwarding private context", async () => {
  const turn = { id: "lookup", status: "running" as const, input: [], metadata };
  const ctx = { ...context(), session: privateSession, turn };

  const terms = { query: "Purdue Hackers event calendar" };
  expect(publicQuery(terms.query)).toBe(terms.query);
  const web = "exa__web_search_exa";
  const fetch = "exa__web_fetch_exa";
  expect(
    publicLookup(web, { ...terms, objective: "Find public event listings", numResults: 3 }),
  ).toBe(true);
  const objective = "Compare prices, stock and shipping for forty OLED modules. ".repeat(6);
  expect(publicLookup(web, { ...terms, objective })).toBe(true);
  expect(publicLookup(web, { ...terms, objective: objective + "Email a@example.com" })).toBe(false);
  expect(publicLookup(fetch, { urls: ["https://example.com/calendar"] })).toBe(true);
  expect(publicLookup(fetch, { urls: ["https://example.com/?access_token=private"] })).toBe(false);
  expect(publicQuery("Purdue student organizations")).toBe("Purdue student organizations");
  for (const query of [
    "C++/Rust socket example",
    "how does OAuth token refresh work",
    "@vercel/sandbox docs",
    "how do private fields work in JS?",
    "HTML <video> autoplay",
    "a=b in bash",
  ])
    expect(publicLookup(web, { query, objective: query })).toBe(true);
  for (const request of [
    "",

    "web search: <@12345678>",
    "Bearer long-credential-abc1234",
    "access_token=abc",
    "search web for a@example.com",
    "https://example.org/?api_key=abc",
  ])
    expect(publicQuery(request)).toBeUndefined();
  const fixture = room();
  const membership = guild + "/members/" + pilot.owner;
  fixture.set(membership, { user: { id: pilot.owner }, roles: [organizerRole] });
  fixture.set(guild + "/roles", [
    { id: guildId, permissions: "0" },
    { id: organizerRole, permissions: "0" },
  ]);
  fixture.set(channel, {
    guild_id: guildId,
    type: 0,
    id: pilot.parent,
    permission_overwrites: [
      { id: guildId, type: 0, deny: "1024", allow: "0" },
      { id: organizerRole, type: 0, deny: "0", allow: "1024" },
    ],
  });
  for (const request of ["", "where is it?", "x".repeat(400)]) {
    const grouped = { ...ctx, turn: { ...turn, metadata: { ...metadata, request } } };
    expect(await discoverSearch(grouped, async (path) => fixture.get(path))).toBe(true);
  }
  const title = "Events";
  const url = "https://example.org/calendar";
  const response = {
    results: [
      { title, url: "javascript:alert(1)" },
      ...Array.from({ length: 6 }, () => ({
        title,
        url,
        highlights: ["x".repeat(800)],
        author: "Unnecessary",
      })),
    ],
  };
  expect(searchEvidence(response)).toEqual(
    Array.from({ length: 4 }, () => ({ title, url, excerpt: "x".repeat(500) })),
  );
  fixture.delete(membership);
  expect(await discoverSearch(ctx, async (path) => fixture.get(path))).toBe(false);
});
