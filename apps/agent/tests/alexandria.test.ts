/** @fileoverview Resolve MCP citations against a mutable Discord fixture. */

import { afterEach, beforeEach, expect, test } from "bun:test";

import { panic } from "better-result";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { emptySessionView } from "eve/events";
import type { HarnessRequest } from "eve/experimental/harness";
import type { DynamicContext } from "eve/tools";

import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import connection from "../agent/connections/alexandria.ts";
import {
  archiveTool,
  guardHistory,
  historyInput,
  historyReceipt,
  historySources,
  authorized,
  projectHistory,
  researchTool,
} from "../agent/lib/alexandria.ts";
import { discordAuth, guildId, organizerRole } from "../lib/access.ts";
import { recheckHistory } from "../lib/history.ts";
import { wireNull } from "../lib/wire.ts";
import { sessionView } from "./machines/disclosure.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const archiveToken = "loopback-archive-token-0123456789";
const botToken = "isolated-bot-token";
const prior = ["ALEXANDRIA_MCP_TOKEN", "ALEXANDRIA_ENABLED"].map(
  (key) => [key, process.env[key]] as const,
);
const { parent, thread, owner } = pilot;
const first = "100000000000000005";
const reply = "100000000000000006";
const privateRoom = "100000000000000007";
const auth = { current: organizer, initiator: organizer };
const query = { action: "search", question: "How many irons?" } as const;
const permissions = String(PermissionFlagsBits.ViewChannel);
const readHistory = String(PermissionFlagsBits.ReadMessageHistory);
const guild = "/guilds/" + guildId;
const uri = "https://discord.com/channels/" + guildId + "/";
const link = uri + parent + "/" + first;
const threadLink = uri + thread + "/" + reply;
const result = "1. 2026-01-01  ·  body #1\n   obsolete excerpt\n   " + link + "\n";

beforeEach(() => {
  process.env.ALEXANDRIA_ENABLED = "true";
  process.env.ALEXANDRIA_MCP_TOKEN = archiveToken;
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

function run(box: ReturnType<typeof discord>, output: unknown = result) {
  return projectHistory(output, auth, box.read);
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

test("Eve discovers a configured archive reader, with no impersonation by steering or routines", async () => {
  const evaluate = dynamicEvaluate(connection);
  const ctx = context();
  const selected = await evaluate(ctx);
  expect(selected).toMatchObject({
    instanceKey: "alexandria:" + ctx.session.id,
    tools: { allow: ["alexandria_research", "alexandria"] },
  });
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
  process.env.WACK_CHANNEL_POLICY = process.env.WACK_CHANNEL_POLICY?.replace(
    '"history.search"',
    '"public.create"',
  );
  expect(await evaluate(ctx)).toBeTruthy();
  process.env.WACK_CHANNEL_POLICY = policy;
  delete process.env.ALEXANDRIA_ENABLED;
  expect(await evaluate(ctx)).toBe(wireNull);
  for (const tool of [archiveTool, researchTool])
    expect(
      await authorized(
        { question: query.question },
        auth,
        AbortSignal.timeout(1000),
        () => panic("Disabled archive checked Discord"),
        tool,
      ),
    ).toBe(false);
  process.env.ALEXANDRIA_ENABLED = "true";
  delete process.env.ALEXANDRIA_MCP_TOKEN;
  expect(await evaluate(ctx)).toBe(wireNull);
});

test("the archive sees only approved actions and validated inputs", async () => {
  const box = discord();
  for (const input of [
    { ...query, action: "sql" },
    { ...query, lead: {} },
    { ...query, token: archiveToken },
    { ...query, question: "x\0y" },
    { action: "context", question: "1" },
    { action: "related", question: link },
  ])
    expect(historyInput.safeParse(input).success).toBe(false);
  const long = { question: "Earlier discussion. ".repeat(24) + "What changed?" };
  expect(historyInput.parse(long).question).toBe(long.question);
  expect(await authorized(long, auth, AbortSignal.timeout(1000), box.read, researchTool)).toBe(
    true,
  );
  for (const action of ["investigate", "search", "lexical", "discover", "context", "related"]) {
    const input = {
      action,
      question: ["context", "related"].includes(action) ? first : query.question,
    };
    expect(await authorized(input, auth, AbortSignal.timeout(1000), box.read)).toBe(true);
  }
});
test("bare IDs resolve through the archive and only accessible Discord originals reach the model", async () => {
  const box = discord();
  const signal = AbortSignal.timeout(1000);
  expect(
    await authorized(
      { question: query.question, lead: { channel: privateRoom } },
      auth,
      signal,
      box.read,
    ),
  ).toBe(false);
  for (const lead of [{ open: first }, { anchors: [first, reply] }]) {
    expect(await authorized({ question: query.question, lead }, auth, signal, box.read)).toBe(true);
  }
  const ids = [first, reply, privateRoom]
    .map((id) => "[" + id + "] 2026-01-01T00:00Z stale")
    .join("\n");
  const evidence = historyReceipt.parse(
    await projectHistory(ids, auth, box.read, undefined, async (anchors) => {
      expect(anchors).toEqual([first, reply, privateRoom]);
      return new Map([
        [first, parent],
        [reply, thread],
        [privateRoom, privateRoom],
      ]);
    }),
  ).evidence;
  expect(evidence.map((item) => item.url)).toEqual([link, threadLink]);
  expect(JSON.stringify(evidence)).not.toContain("stale");
});
test("only current, structured messages from the authorized parent or public thread become evidence", async () => {
  const output = [
    result,
    "   " + link,
    "   " + threadLink,
    "   " + uri + privateRoom + "/100000000000000009",
    "   " + link.replace(guildId, privateRoom),
    "   " + link + "?spoof",
    "   " + link.replace("discord.com", "discord.com.invalid"),
    archiveToken,
  ].join("\n");
  const box = discord();
  box.post.content += " " + botToken + " " + archiveToken + " Bearer synthetic-credential";
  const answer = await run(box, output);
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
});

test("an embed-only result uses the live fields and invalidates the citation after an edit", async () => {
  const box = discord();
  const card = {
    title: "Officers",
    fields: [{ name: "Effective", value: "May 1" }],
    url: "https://example.org/?token=private",
  };
  box.replies.set(path(parent, first), { ...box.post, content: "", embeds: [card] });
  const { evidence } = historyReceipt.parse(await run(box));
  expect(evidence[0]?.text).toBe("[Discord embed] Officers\nEffective: May 1");
  const sources = evidence.map((entry) => entry.source);
  expect(await recheckHistory(organizer, sources, box.read)).toBe(true);
  card.title = "Draft";
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
});

test("a thread recap keeps the opener among 45 live messages in one bounded read per check", async () => {
  const box = discord();
  const posts = Array.from({ length: 45 }, (_, i) => ({
    ...box.post,
    id: i === 0 ? thread : "1000000000000001" + String(i).padStart(2, "0"),
    channel_id: thread,
    content: i === 0 ? "I started this project before finals. ".repeat(40).trim() : "Update " + i,
  })).reverse();
  const trigger = "100000000000000145";
  const actor = {
    ...organizer,
    attributes: { ...organizer.attributes, discordMessageId: trigger },
  };
  const page = "/channels/" + thread + "/messages?before=" + trigger + "&limit=100";
  box.replies.set(page, posts);
  const candidates = ["100000000000000146", trigger, ...posts.map((item) => item.id)];
  const output = {
    messages: candidates.map((id) => ({ channel_id: thread, id, content: "stale" })),
  };
  const result = await projectHistory(
    output,
    { current: actor, initiator: actor },
    box.read,
    "discord__fetch_messages",
  );
  if ("error" in result) return expect.unreachable(result.error);
  expect(result.evidence).toHaveLength(45);
  expect(result.evidence.at(-1)?.text).toBe(
    "I started this project before finals. ".repeat(40).trim(),
  );
  expect(result.evidence[0]?.text).toBe("Update 44");
  expect(JSON.stringify(result)).not.toContain("stale");
  const sources = result.evidence.map((item) => item.source);
  expect(historySources(sessionView(["raw"], sources), "turn-0")).toEqual(sources);
  expect(await recheckHistory(organizer, sources, box.read)).toBe(true);
  expect(box.log.filter((route) => route.includes("/messages"))).toEqual([page, page]);
  const opener = posts.at(-1);
  if (!opener) return panic("Missing thread opener");
  opener.content = "Edited";
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  posts.pop();
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  box.member.roles = [];
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
});

test("only the current thread gets the larger text budget and all pages require valid originals", async () => {
  const box = discord();
  const posts = Array.from({ length: 100 }, (_, i) => ({
    ...box.post,
    id: "1000000000000001" + String(i).padStart(2, "0"),
    channel_id: thread,
    content: "a".repeat(319) + "🌲 trailing text",
    type: i === 0 ? 6 : 0,
  })).reverse();
  const page = "/channels/" + thread + "/messages?before=100000000000000200&limit=100";
  box.replies.set(page, posts);
  const lookup = (channel_id: string) =>
    projectHistory(
      { messages: posts.map(({ id }) => ({ id, channel_id })) },
      auth,
      box.read,
      "discord__fetch_messages",
    );
  const result = await lookup(thread);
  if ("error" in result) return expect.unreachable(result.error);
  expect(result.evidence).toHaveLength(99);
  expect(result.evidence.every((quote) => quote.text.isWellFormed())).toBe(true);
  expect(box.log.filter((route) => route.includes("/messages"))).toEqual([page]);
  for (const item of posts) box.replies.set(path(parent, item.id), { ...item, channel_id: parent });
  const other = await lookup(parent);
  if ("error" in other) return expect.unreachable(other.error);
  expect(other.evidence).toHaveLength(99);
  const size = (rows: { text: string }[]) => rows.reduce((sum, item) => sum + item.text.length, 0);
  expect(size(result.evidence)).toBeLessThanOrEqual(32_000);
  expect(size(result.evidence)).toBeGreaterThan(24_000);
  expect(size(other.evidence)).toBeLessThanOrEqual(24_000);
  expect(result).toHaveProperty("partial", true);
  expect(other).toHaveProperty("partial", true);
  expect(box.log.filter((route) => route.includes("/messages?"))).toEqual([page]);
});

test("Discord search continues beyond unsupported results and reports incomplete evidence", async () => {
  const box = discord();
  delete process.env.ALEXANDRIA_ENABLED;
  const messages = Array.from({ length: 25 }, (_, i) => {
    const id = "1000000000000001" + String(i).padStart(2, "0");
    box.replies.set(path(parent, id), {
      ...box.post,
      id,
      content: i < 12 ? "" : "Update " + i,
      attachments: [{ id: first }],
    });
    return [{ id, channel_id: parent }];
  });
  const search = (input: unknown) =>
    projectHistory(input, auth, box.read, "discord__search_messages");
  const page = await search({ messages });
  if ("error" in page) return expect.unreachable(page.error);
  expect(page.evidence).toHaveLength(13);
  expect(page.evidence.at(-1)?.text).toBe("Update 24");
  expect(page).toHaveProperty("partial", true);
  expect(await search({ messages: [] })).toEqual({ source: "Discord", evidence: [] });
  expect(await search({ messages: messages.slice(0, 12) })).toEqual({
    error: "Discord history could not be verified.",
  });
  expect(await search({ error: "private" })).toHaveProperty("error");
});

test("context prioritizes the seed, direct replies and neighbors on both sides", async () => {
  const box = discord();
  const previous = Array.from({ length: 4 }, (_, i) => "10000000000000001" + i);
  for (const id of previous) box.replies.set(path(parent, id), { ...box.post, id });
  const correction = "100000000000000099";
  box.replies.set(path(parent, reply), { ...box.post, id: reply });
  box.replies.set(path(parent, correction), { ...box.post, id: correction });
  const timeline = [...previous, first, reply, correction]
    .map(
      (id) =>
        "[" +
        (id === first
          ? "▶ SEED"
          : id === correction
            ? "reply"
            : id === reply
              ? "after"
              : "before") +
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
  const answer = await run(box, timeline);
  const evidence = historyReceipt.safeParse(answer).data?.evidence;
  expect(evidence?.[0]?.url).toBe(link);
  expect(evidence?.map((item) => item.source.message)).toEqual([
    first,
    correction,
    previous.at(-1) ?? panic("Missing neighbor"),
    reply,
    ...previous.slice(0, -1).reverse(),
  ]);
});

test("unbound seeds are searchable, missing Discord permissions withhold the originals", async () => {
  const box = discord();
  expect(
    await authorized(
      { action: "context", question: privateRoom },
      auth,
      AbortSignal.timeout(1000),
      box.read,
    ),
  ).toBe(true);
  expect(await run(box, result.replace(link, uri + privateRoom + "/" + first))).toHaveProperty(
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
  expect(await run(exposed)).toHaveProperty("evidence");
  expect(await authorized(query, auth, AbortSignal.abort(), box.read)).toBe(false);
});

test("a role revoked while the archive is running suppresses all retrieved text", async () => {
  const box = discord();
  expect(await authorized(query, auth, AbortSignal.timeout(1000), box.read)).toBe(true);
  box.member.roles = [];
  const answer = await run(box);
  expect(answer).toHaveProperty("error");
  expect(JSON.stringify(answer)).not.toContain(box.post.content);
});

test("malformed MCP results and inaccessible originals stay private", async () => {
  const box = discord();
  const errors = await Promise.all(
    ["x".repeat(96_000) + result, { result, debug: archiveToken }, "No matching messages."].map(
      (output) => run(box, output),
    ),
  );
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
  expect(new Set(errors.map((value) => JSON.stringify(value))).size).toBe(1);
  expect(errors[0]).toHaveProperty("error");
  expect(JSON.stringify(errors)).not.toContain(archiveToken);
});

test("delivery and model context revalidate only this turn's distinct sources", async () => {
  const box = discord();
  const receipt = historyReceipt.parse(await run(box));
  const checked = receipt.evidence.map((item) => item.source);
  const view = sessionView(["raw output", "raw again"], checked);
  expect(historySources(sessionView([receipt, receipt]), "turn-0")).toEqual(checked);
  const many = Array.from({ length: 49 }, (_, i) => ({
    ...receipt,
    evidence: receipt.evidence.map((item) => ({
      ...item,
      source: { ...item.source, digest: i.toString(16).padStart(64, "0") },
    })),
  }));
  expect(historySources(sessionView(many), "turn-0")).toHaveLength(49);
  expect(
    historySources(sessionView([many[0] ?? receipt, receipt], undefined, "call-0"), "turn-0"),
  ).toEqual(checked);
  expect(historySources(sessionView(["raw"], wireNull), "turn-0")).toEqual([]);
  const sources = historySources(view, "turn-0") ?? [];
  expect(sources).toHaveLength(1);
  expect(JSON.stringify(sources)).not.toContain(box.post.content);
  expect(await recheckHistory(organizer, sources, box.read)).toBe(true);
  const ctx = { view, turnId: "turn-0", session: context().session };
  const request: HarnessRequest = {
    instructions: [],
    messages: [
      { role: "assistant", content: box.post.content },
      { role: "user", content: "Draw a butterfly" },
    ],
    tools: {},
  };
  expect(await guardHistory(ctx, request, box.read)).toBe(request);
  const pending = { ...ctx, view: sessionView(["raw output"], wireNull), latestData: view };
  expect(await guardHistory(pending, request, box.read)).toBe(request);
  const later = { ...ctx, view: sessionView(many), turnId: "new" };
  let reads = 0;
  await guardHistory(later, request, async () => {
    reads++;
    return undefined;
  });
  expect(historySources(later.view, later.turnId)).toBeUndefined();
  expect(reads).toBe(0);
  const previous = box.post.content;
  box.post.content = "We bought 17 irons.";
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  const guarded = await guardHistory(pending, request, box.read);
  expect(guarded.tools).toBe(request.tools);
  expect(guarded.messages).toEqual([{ role: "user", content: "Draw a butterfly" }]);
  expect(guarded.toolChoice).toBeUndefined();
  expect(JSON.stringify(guarded)).not.toContain(previous);
  box.post.content = previous;
  box.member.roles = [];
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  box.member.roles = [organizerRole];
  box.replies.delete(path(parent, first));
  expect(await recheckHistory(organizer, sources, box.read)).toBe(false);
  expect(await run(box)).toHaveProperty("error");
  expect(historySources(sessionView([await run(box)]), "turn-0")).toBeUndefined();
  expect(historySources(sessionView([{ source: "Alexandria" }]), "turn-0")).toEqual([]);
  expect(historySources(emptySessionView(), "turn-0")).toBeUndefined();
});

test("an organizer can open and cite another room from public until their role is revoked", async () => {
  const box = discord();
  const source = {
    id: privateRoom,
    guild_id: guildId,
    type: 0,
    permission_overwrites: box.overwrites,
  };
  box.replies.set("/channels/" + privateRoom, source);
  box.replies.set(path(privateRoom, first), { ...box.post, channel_id: privateRoom });
  const output = result.replace(link, uri + privateRoom + "/" + first);
  const receipt = historyReceipt.parse(await run(box, output));
  const refs = receipt.evidence.map((entry) => entry.source);
  expect(await recheckHistory(organizer, refs, box.read)).toBe(true);
  expect(
    await authorized(
      { action: "context", question: first },
      auth,
      AbortSignal.timeout(1000),
      box.read,
    ),
  ).toBe(true);

  process.env.WACK_CHANNEL_POLICY = "{}";
  const actor = discordAuth({ ...pilot, organizer: true });
  const shared = { current: actor, initiator: actor };
  const signal = AbortSignal.timeout(1000);
  const targeted = { question: query.question, lead: { channel: privateRoom, text: "irons" } };
  expect(await authorized(targeted, shared, signal, box.read)).toBe(true);
  expect(await projectHistory(output, shared, box.read)).toEqual(receipt);
  const idOnly = "[" + first + "] 2026-01-01T00:00Z stale";
  expect(
    await projectHistory(
      idOnly,
      shared,
      box.read,
      undefined,
      async () => new Map([[first, privateRoom]]),
    ),
  ).toEqual(receipt);
  expect(await recheckHistory(actor, refs, box.read)).toBe(true);
  box.member.roles = [];
  expect(await projectHistory(output, shared, box.read)).toHaveProperty("error");
  expect(await recheckHistory(actor, refs, box.read)).toBe(false);
  expect(await authorized(targeted, shared, signal, box.read)).toBe(false);

  box.replies.set(guild + "/roles", [{ id: guildId, permissions: "66560" }]);
  box.replies.set("/channels/" + parent, { ...source, id: parent, permission_overwrites: [] });
  box.replies.set("/channels/" + privateRoom, { ...source, permission_overwrites: [] });
  const member = discordAuth({ ...pilot, organizer: false });
  const session = { current: member, initiator: member };
  expect(await projectHistory(output, session, box.read)).toEqual(receipt);
  delete process.env.ALEXANDRIA_ENABLED;
  const match = { channel_id: privateRoom, id: first, content: "untrusted" };
  const direct = await projectHistory(
    { messages: [[match]] },
    session,
    box.read,
    "discord__search_messages",
  );
  expect(direct).toEqual({ ...receipt, source: "Discord" });
  expect(await recheckHistory(member, refs, box.read)).toBe(true);
  box.replies.set("/channels/" + privateRoom, source);
  expect(await recheckHistory(member, refs, box.read)).toBe(false);
  expect(
    await projectHistory({ message: match }, session, box.read, "discord__get_message"),
  ).toHaveProperty("error");
});

test("research projects the live image revision, drops uncited prose and detects replacement", async () => {
  const box = discord();
  const photo = { ...box.post, content: "", attachments: [{ id: reply }] };
  box.replies.set(path(parent, first), photo);
  const report = {
    findings: [{ text: "Unverified prose" }],
    evidence: [
      {
        id: first,
        channel: parent,
        author: owner,
        editedAt: wireNull,
        fields: [{ kind: "ocr", path: "attachments[0]", text: "Poster" }],
      },
    ],
  };
  const runResearch = () => projectHistory(JSON.stringify(report), auth, box.read, researchTool);
  const output = await runResearch();
  if ("error" in output) return expect.unreachable(output.error);
  expect(JSON.stringify(output)).not.toContain("Unverified prose");
  expect(output.evidence[0]?.text).toContain("Poster");
  const refs = output.evidence.map((row) => row.source);
  expect(await recheckHistory(organizer, refs, box.read)).toBe(true);
  box.replies.set(path(parent, first), { ...photo, attachments: [{ id: privateRoom }] });
  expect(await recheckHistory(organizer, refs, box.read)).toBe(false);
  box.replies.set(path(parent, first), { ...photo, edited_timestamp: "2026-01-03T00:00:00Z" });
  expect(await runResearch()).toHaveProperty("error");
});
