/** @fileoverview Search may use public evidence only after a current, independent audience check. */

import { beforeEach, expect, test } from "bun:test";

import { MockLanguageModelV4 } from "ai/test";
import { panic } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import {
  searchRequest,
  searchTopic,
  organizerSearch,
  organizerWebSearch,
  searchGateway,
} from "../agent/lib/search.ts";
import webSearch, { discoverSearch } from "../agent/tools/web_search.ts";
import { discordAuth, guildId, organizerRole } from "../lib/access.ts";
import { wireNull } from "../lib/wire.ts";
import { pilot, bot, organizer, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
beforeEach(() => {
  process.env.ORGANIZER_CHANNEL_IDS = "";
});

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

test("Eve supplies Gateway Exa search with five short highlights in an eligible public thread", async () => {
  const fixture = room();
  const reads: string[] = [];
  const tool = await discoverSearch(context(), async (path) => {
    reads.push(path);
    return fixture.get(path);
  });
  expect(tool).toMatchObject({
    provider: "exa",
    providerOptions: {
      exa: {
        numResults: 5,
        contents: { highlights: { maxCharacters: 500 }, text: false, subpages: 0 },
      },
    },
  });
  expect(reads.toSorted()).toEqual([...fixture.keys()].sort());
});

test("a missing permission, a private channel or an in-flight policy change blocks web search", async () => {
  for (const key of room().keys()) {
    const fixture = room();
    fixture.delete(key);
    expect(await discoverSearch(context(), async (path) => fixture.get(path))).toBe(wireNull);
  }
  const fixture = room();
  fixture.set(guild + "/roles", [{ id: guildId, permissions: "1024" }]);
  expect(await discoverSearch(context(), async (path) => fixture.get(path))).toBe(wireNull);
  fixture.set(guild + "/roles", [{ id: guildId, permissions: history }]);
  expect(
    await discoverSearch(context(), async (path) => {
      process.env.ORGANIZER_CHANNEL_IDS = pilot.parent;
      return fixture.get(path);
    }),
  ).toBe(wireNull);
});

test("server-side search never opens to scheduled, steered, private or delegated work", async () => {
  const discover = dynamicEvaluate(webSearch);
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
    { ...session, auth: { current: organizer, initiator: organizer } },
  ])
    expect(await discover({ ...ctx, session: input, memo: unavailable })).toBe(wireNull);
  expect(await discover({ ...ctx, turn: wireNull, memo: unavailable })).toBe(wireNull);
  expect(await discoverSearch(context(AbortSignal.abort()), unavailable)).toBe(wireNull);
  process.env.ORGANIZER_CHANNEL_IDS = pilot.parent;
  expect(await discover({ ...ctx, memo: unavailable })).toBe(wireNull);
  expect(
    await discover({
      ...ctx,
      session: { ...session, auth: { current: organizer, initiator: organizer } },
      memo: unavailable,
    }),
  ).toBe(wireNull);
});

const privateSession = { ...session, auth: { current: organizer, initiator: organizer } };
const metadata = {
  source: "100000000000000006",
  request: "search the web for Purdue Hackers event calendar",
  evidence: "Never send this private evidence.",
};

test("the AI SDK returns only provider evidence for the bound query in a single step", async () => {
  const query = "Purdue Hackers event calendar";
  const call = { toolName: "exaSearch", toolCallId: "lookup" };
  const result = { results: [{ title: "Events", url: "https://example.org/calendar" }] };
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [
        { ...call, type: "tool-call", input: JSON.stringify({ query }), providerExecuted: true },
        { ...call, type: "tool-result", result },
        { type: "text", text: "Unverified model output" },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  });
  const signal = AbortSignal.timeout(2000);
  expect(await searchGateway(query, signal, model)).toEqual(result);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(model.doGenerateCalls[0]?.prompt).toHaveLength(2);
  expect(model.doGenerateCalls[0]?.toolChoice).toEqual({ type: "auto" });
  expect(await searchGateway("a different query", signal, model)).toBeUndefined();
});

test("an organizer can research a question without a command or forwarding private context", async () => {
  process.env.ORGANIZER_CHANNEL_IDS = pilot.parent;
  const turn = { id: "lookup", status: "running" as const, input: [], metadata };
  const ctx = { ...context(), session: privateSession, turn };
  expect(await dynamicEvaluate(webSearch)(ctx)).toBe(organizerWebSearch);
  const question = "when is the Purdue Hackers event calendar available?";
  const terms = { query: "Purdue Hackers event calendar" };
  expect(searchTopic(question, terms)).toBe(terms.query);
  expect(searchTopic(question, { query: metadata.evidence })).toBeUndefined();
  for (const request of [
    "",
    "look up our notes",
    "web search: <@12345678>",
    "google bearer credentials",
    "search web for a@example.com",
    "web search: " + "a".repeat(241),
    "web search: example\nadditional context",
  ])
    expect(searchTopic(question, { query: request })).toBeUndefined();
  expect(searchRequest(session, metadata)).toBeUndefined();
  const staff = discordAuth({ ...pilot, organizer: false, staff: true });
  expect(searchRequest({ ...session, auth: { current: staff, initiator: staff } }, metadata)).toBe(
    metadata.request,
  );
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
  const search = (run: (query: string) => Promise<unknown>) =>
    organizerSearch(
      privateSession,
      { metadata: { ...metadata, request: question }, input: terms },
      AbortSignal.timeout(1000),
      async (path) => fixture.get(path),
      run,
    );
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
  expect(
    await search(async (query) => {
      expect(query).toBe("Purdue Hackers event calendar");
      return response;
    }),
  ).toEqual({
    evidence: Array.from({ length: 4 }, () => ({ title, url, excerpt: "x".repeat(500) })),
  });
  expect(
    await search(async () => {
      fixture.delete(membership);
      return response;
    }),
  ).toHaveProperty("error");
  expect(await search(async () => panic("Revoked organizer"))).toHaveProperty("error");
});
