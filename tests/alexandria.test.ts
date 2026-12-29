/** @fileoverview Serve the archive protocol on loopback and resolve cited messages against a mutable Discord fixture. */
import { afterEach, beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { emptySessionView, foldEvents, type Fact, type JsonValue } from "eve/events";
import type { HarnessRequest } from "eve/experimental/harness";
import type { DynamicContext } from "eve/tools";

import {
  guardHistory,
  historyInput,
  historyReceipt,
  historySources,
  searchHistory,
} from "../agent/lib/alexandria.ts";
import searchTool from "../agent/tools/search_history.ts";
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";
import { discordAuth, guildId, organizerRole } from "../shared/access.ts";
import { recheckHistory } from "../shared/history.ts";
import { wireNull } from "../shared/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const archiveToken = "loopback-archive-token-0123456789";
const botToken = "isolated-bot-token";
const prior = ["VERCEL", "ALEXANDRIA_API_URL", "ALEXANDRIA_API_TOKEN"].map(
  (key) => [key, process.env[key]] as const,
);
const { parent, thread, owner } = pilot;
const first = "100000000000000005";
const reply = "100000000000000006";
const privateRoom = "100000000000000007";
const auth = { current: organizer, initiator: organizer };
const query = { action: "search", value: "How many irons?" } as const;
const permissions = String(PermissionFlagsBits.ViewChannel);
const readHistory = String(PermissionFlagsBits.ReadMessageHistory);
const guild = "/guilds/" + guildId;
const uri = "https://discord.com/channels/" + guildId + "/";
const link = uri + parent + "/" + first;
const threadLink = uri + thread + "/" + reply;
const result = "1. 2026-01-01  ·  body #1\n   obsolete excerpt\n   " + link + "\n";

beforeEach(() => {
  delete process.env.VERCEL;
  process.env.ALEXANDRIA_API_TOKEN = archiveToken;
  process.env.DISCORD_BOT_TOKEN = botToken;
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [parent]: {
      environment: "organizer",
      initiative: "off",
      memory: "review",
      capabilities: ["history.search"],
      cooldownSeconds: 0,
      dailyBudget: 0,
    },
  });
});
afterEach(() => {
  for (const [key, value] of prior) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function archive(respond = () => Response.json({ result })) {
  const requests: { method: string; path: string; token: string; body: string; length: number }[] =
    [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push({
        method: req.method,
        path: URL.parse(req.url)?.pathname ?? "",
        token: req.headers.get("authorization") ?? "",
        length: Number(req.headers.get("content-length")),
        body: await req.text(),
      });
      return respond();
    },
  });
  process.env.ALEXANDRIA_API_URL = server.url.origin + "/search";
  return {
    requests,
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

function path(room: string, id: string) {
  return "/channels/" + room + "/messages/" + id;
}

function discord() {
  const identity = { id: bot, bot: true };
  const member = { user: { id: owner }, roles: [organizerRole] };
  const overwrites = [
    { id: guildId, type: 0, allow: "0", deny: permissions },
    { id: organizerRole, type: 0, allow: permissions, deny: "0" },
    { id: bot, type: 1, allow: permissions, deny: "0" },
  ];
  const post = {
    channel_id: parent,
    id: first,
    guild_id: guildId,
    type: 0,
    author: { id: owner },
    timestamp: "2026-01-01T00:00:00+00:00",
    edited_timestamp: wireNull,
    content: "We bought 15 irons.",
  };
  const roles = [
    { id: guildId, permissions: readHistory },
    { id: organizerRole, permissions: "0" },
  ];
  const replies = new Map<string, unknown>([
    ["/users/@me", identity],
    [guild + "/members/" + owner, member],
    [guild + "/members/" + bot, { user: identity, roles: [] }],
    [guild + "/roles", roles],
    [
      "/channels/" + parent,
      {
        id: parent,
        type: ChannelType.GuildText,
        guild_id: guildId,
        permission_overwrites: overwrites,
      },
    ],
    [
      "/channels/" + thread,
      { id: thread, type: ChannelType.PublicThread, guild_id: guildId, parent_id: parent },
    ],
    [path(parent, first), post],
    [
      path(thread, reply),
      { ...post, id: reply, channel_id: thread, type: 19, content: "Three more arrived." },
    ],
  ]);
  const log: string[] = [];
  const read = async (route: string) => {
    log.push(route);
    return replies.get(route);
  };
  return { read, log, post, replies, overwrites, member };
}

function run(box: ReturnType<typeof discord>, signal = AbortSignal.timeout(1000)) {
  return searchHistory(query, auth, signal, box.read);
}

function context(): DynamicContext {
  return {
    session: { id: "history-fixture", auth },
    view: emptySessionView(),
    model: { id: "test" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now: new Date(0),
    messages: async () => [],
    memo: async () => panic("Unexpected authorization cache"),
    getSandbox: async () => panic("Unexpected sandbox"),
  };
}

test("Eve discovers a configured organizer-only tool, with no impersonation by steering or routines", async () => {
  await using server = archive();
  const evaluate = dynamicEvaluate(searchTool);
  const ctx = context();
  const selected = await evaluate(ctx);
  expect(selected).not.toBe(wireNull);
  expect(JSON.stringify(selected)).not.toContain(archiveToken);
  const member = discordAuth({ ...pilot, organizer: false });
  for (const current of [member, wireNull, { ...organizer, principalType: "routine" }]) {
    expect(
      await evaluate({ ...ctx, session: { ...ctx.session, auth: { ...auth, current } } }),
    ).toBe(wireNull);
  }
  expect(
    await evaluate({ ...ctx, session: { ...ctx.session, auth: { ...auth, steeredBy: [member] } } }),
  ).toBe(wireNull);
  const policy = process.env.WACK_CHANNEL_POLICY ?? "{}";
  process.env.WACK_CHANNEL_POLICY = "{}";
  expect(await evaluate(ctx)).toBe(wireNull);
  process.env.WACK_CHANNEL_POLICY = policy;
  for (const url of [
    "",
    "http://remote.invalid/search",
    "https://host.invalid/search?token=secret",
  ]) {
    process.env.ALEXANDRIA_API_URL = url;
    expect(await evaluate(ctx)).toBe(wireNull);
  }
  process.env.ALEXANDRIA_API_URL = "https://archive.invalid/search";
  delete process.env.ALEXANDRIA_API_TOKEN;
  expect(await evaluate(ctx)).toBe(wireNull);
  expect(server.requests).toEqual([]);
});

test("the archive sees only approved actions and validated inputs", async () => {
  await using server = archive();
  const box = discord();
  for (const input of [
    { ...query, action: "sql" },
    { ...query, lead: {} },
    { ...query, token: archiveToken },
    { ...query, value: "x\0y" },
    { ...query, value: "x".repeat(401) },
    { action: "context", value: "1" },
    { action: "related", value: link },
  ])
    expect(historyInput.safeParse(input).success).toBe(false);
  for (const action of historyInput.shape.action.options) {
    const input = { action, value: ["related", "context"].includes(action) ? first : query.value };
    const result = await searchHistory(input, auth, AbortSignal.timeout(1000), box.read);
    expect(historyReceipt.safeParse(result).success).toBe(true);
    const body = JSON.stringify(input);
    expect(server.requests.at(-1)).toEqual({
      method: "POST",
      path: "/search",
      token: "Bearer " + archiveToken,
      body,
      length: Buffer.byteLength(body),
    });
  }
  expect(server.requests).toHaveLength(5);
});

test("only current, structured messages from the authorized parent or public thread become evidence", async () => {
  await using server = archive(() =>
    Response.json({
      result: [
        result,
        "   " + link,
        "   " + threadLink,
        "   " + uri + privateRoom + "/100000000000000009",
        "   " + link.replace(guildId, privateRoom),
        "   " + link + "?spoof",
        "   " + link.replace("discord.com", "discord.com.invalid"),
        archiveToken,
      ].join("\n"),
    }),
  );
  const box = discord();
  box.post.content += " " + botToken + " " + archiveToken + " Bearer synthetic-credential";
  const answer = await run(box);
  const entries = historyReceipt.safeParse(answer).data?.evidence;
  expect(entries?.map((item) => item.url)).toEqual([link, threadLink]);
  expect(entries?.[0]?.text).toStartWith("We bought 15 irons.");
  expect(entries?.[1]?.text).toBe("Three more arrived.");
  expect(box.log.filter((value) => value.includes("/messages/"))).toEqual([
    path(parent, first),
    path(thread, reply),
  ]);
  for (const secret of [
    archiveToken,
    botToken,
    privateRoom,
    "synthetic-credential",
    "obsolete excerpt",
  ]) {
    expect(JSON.stringify(answer)).not.toContain(secret);
  }
  expect(server.requests).toHaveLength(1);
});

test("context keeps the requested message ahead of four earlier neighbors", async () => {
  const box = discord();
  const previous = Array.from({ length: 4 }, (_, i) => "10000000000000001" + i);
  for (const id of previous) box.replies.set(path(parent, id), { ...box.post, id });
  const timeline = [...previous, first]
    .map(
      (id) =>
        "[" +
        (id === first ? "▶ SEED" : "before") +
        "] body  ·  " +
        box.post.timestamp +
        "\n   prior wording\n   " +
        uri +
        parent +
        "/" +
        id +
        "\n",
    )
    .join("\n");
  await using server = archive(() => Response.json({ result: timeline }));
  const answer = await searchHistory(
    { action: "context", value: first },
    auth,
    AbortSignal.timeout(1000),
    box.read,
  );
  const evidence = historyReceipt.safeParse(answer).data?.evidence;
  expect(evidence?.[0]?.url).toBe(link);
  expect(evidence).toHaveLength(4);
  expect(server.requests).toHaveLength(1);
});

test("private seeds, missing history permissions and role loss cannot query the archive", async () => {
  await using server = archive();
  const box = discord();
  const seed = { action: "context", value: privateRoom } as const;
  expect(await searchHistory(seed, auth, AbortSignal.timeout(1000), box.read)).toHaveProperty(
    "error",
  );
  box.replies.set(guild + "/roles", [
    { id: guildId, permissions: "0" },
    { id: organizerRole, permissions: "0" },
  ]);
  expect(await run(box)).toHaveProperty("error");
  const other = discord();
  other.member.roles = [];
  expect(await run(other)).toHaveProperty("error");
  const exposed = discord();
  exposed.overwrites.push({ id: privateRoom, type: 0, allow: permissions, deny: "0" });
  expect(await run(exposed)).toHaveProperty("error");
  expect(await run(discord(), AbortSignal.abort())).toHaveProperty("error");
  expect(server.requests).toEqual([]);
});

test("a role revoked while the archive is running suppresses all retrieved text", async () => {
  const box = discord();
  await using server = archive(() => {
    box.member.roles = [];
    return Response.json({ result });
  });
  const answer = await run(box);
  expect(answer).toHaveProperty("error");
  expect(JSON.stringify(answer)).not.toContain(box.post.content);
  expect(server.requests).toHaveLength(1);
});

test("transport failures, redirects, oversized results and inaccessible originals stay private", async () => {
  const responses = [
    new Response(archiveToken, { status: 500 }),
    new Response("", { status: 307, headers: { location: "/redirected" } }),
    new Response(archiveToken, { headers: { "content-type": "application/json" } }),
    Response.json({ result: "x".repeat(96_000) + result }),
    Response.json({ result, debug: archiveToken }),
    Response.json({ result: "No matching messages.\n" }),
  ];
  await using server = archive(() => responses.shift() ?? Response.json({ result }));
  const box = discord();
  const errors = [];
  while (responses.length) errors.push(await run(box));
  for (const replacement of [
    {},
    { ...box.post, id: reply },
    { ...box.post, guild_id: privateRoom },
    { ...box.post, channel_id: thread },
    { ...box.post, content: "" },
    { ...box.post, message_reference: { type: 1 } },
    { ...box.post, webhook_id: bot },
  ]) {
    box.replies.set(path(parent, first), replacement);
    errors.push(await run(box));
  }
  expect(server.requests).toHaveLength(errors.length);
  expect(new Set(errors.map((value) => JSON.stringify(value))).size).toBe(1);
  expect(errors[0]).toHaveProperty("error");
  expect(JSON.stringify(errors)).not.toContain(archiveToken);
});

function sessionView(...outputs: JsonValue[]) {
  const facts: Fact[] = [];
  for (const [i, output] of outputs.entries()) {
    const turnId = "turn-" + i;
    const callId = "call-" + i;
    facts.push(
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId: "msg-" + i }, follows: wireNull },
      },
      {
        type: "call.requested",
        data: { callId, owner: { turnId }, capability: { kind: "tool", name: "search_history" } },
      },
      { type: "call.settled", data: { callId, outcome: "completed", output } },
    );
  }
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

test("delivery and model context revalidate every distinct source, even across follow-ups", async () => {
  await using server = archive();
  const box = discord();
  const receipt = await run(box);
  const view = sessionView(receipt, receipt);
  const sources = historySources(view) ?? [];
  expect(sources).toHaveLength(1);
  expect(JSON.stringify(sources)).not.toContain(box.post.content);
  expect(await recheckHistory(organizer, sources, box.read)).toBe(true);
  const ctx = { view, session: context().session };
  const request: HarnessRequest = {
    instructions: [],
    messages: [{ role: "assistant", content: box.post.content }],
    tools: {},
  };
  expect(await guardHistory(ctx, request, box.read)).toBe(request);
  const previous = box.post.content;
  box.post.content = "We bought 17 irons.";
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  const guarded = await guardHistory(ctx, request, box.read);
  expect(guarded.toolChoice).toBe("none");
  expect(JSON.stringify(guarded)).not.toContain(previous);
  box.post.content = previous;
  box.member.roles = [];
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  box.member.roles = [organizerRole];
  box.replies.delete(path(parent, first));
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  expect(await run(box)).toHaveProperty("error");
  expect(historySources(sessionView(await run(box)))).toBeUndefined();
  expect(historySources(sessionView({ source: "Alexandria" }))).toEqual([]);
  expect(historySources(emptySessionView())).toBeUndefined();
  expect(server.requests).toHaveLength(3);
});
