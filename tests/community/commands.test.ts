/** @fileoverview Exercise the legacy command registry through Discord's actual option parser. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChatInputCommandInteraction,
  Client,
  InteractionType,
  MessageFlags,
  SnowflakeUtil,
} from "discord.js";

import { commands } from "../../gateway/community/commands/index.ts";
import { createShortLink } from "../../gateway/community/commands/phack.ts";
import { commitOverflow } from "../../gateway/community/commit.ts";
import type { CommunityContext } from "../../gateway/community/config.ts";
import { DISCORD_IDS } from "../../gateway/community/core/discord/index.ts";
import { redisClient } from "../../gateway/community/core/redis/client.ts";
import { signedRequest, SITE } from "../../gateway/community/integrations/commit-overflow.ts";
import {
  createPhackLinkWriter,
  type PhackLinkWriter,
} from "../../gateway/community/integrations/phack-links.ts";
import { registerCommands } from "../../scripts/register-commands.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import { pilot } from "../policy-fixture.ts";

const application = "1587315053214965762";
const origin = "https://purduehackers.com/";
const runtime = { renew: async () => true };
const keys = [
  "DISCORD_BOT_CLIENT_ID",
  "WACK_HACK_NIGHT_CHANNEL_ID",
  "PAYLOAD_CMS_API_KEY",
  "COMMIT_OVERFLOW_SECRET",
  "COMMIT_OVERFLOW_READER_SECRET",
  "PHACK_TOKEN",
  "PHACK_URL",
  "BADGES_URL",
  "BADGES_API_SECRET",
  "BADGES_CHANNEL_ID",
  "DASHBOARD_GLOBAL_CONFIG",
  "VERCEL_API_TOKEN",
];
const previous = new Map<string, string | undefined>();
beforeEach(() => {
  for (const key of keys) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.DISCORD_BOT_CLIENT_ID = application;
});
afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

interface Input {
  command: string;
  member?: boolean;
  user?: string;
  destination?: string;
  slug?: string;
  subcommand?: string;
}

function interaction(client: Client<true>, input: Input) {
  const choices = input.subcommand
    ? [{ name: input.subcommand, type: ApplicationCommandOptionType.Subcommand, options: [] }]
    : [
        {
          name: input.command === "image-drop" ? "event" : "destination",
          type: ApplicationCommandOptionType.String,
          value: input.destination ?? origin,
        },
        ...(input.slug
          ? [{ name: "slug", type: ApplicationCommandOptionType.String, value: input.slug }]
          : []),
      ];
  const item = Reflect.construct(ChatInputCommandInteraction, [
    client,
    {
      type: InteractionType.ApplicationCommand,
      entitlements: [],
      authorizing_integration_owners: { 0: guildId },
      channel: { id: pilot.parent },
      guild_id: guildId,
      application_id: application,
      id: SnowflakeUtil.generate().toString(),
      member: {
        user: { id: input.user ?? pilot.owner, bot: false, username: "member" },
        roles: input.member ? [] : [organizerRole],
      },
      data: { type: ApplicationCommandType.ChatInput, name: input.command, options: choices },
    },
  ]);
  if (!(item instanceof ChatInputCommandInteraction)) return panic("Invalid interaction fixture");
  const replies: unknown[] = [];
  const respond = async (payload: unknown) => {
    replies.push(payload);
  };
  Object.assign(item, { deferReply: respond, editReply: respond, reply: respond });
  return { item, replies };
}

function fixture(privateRoom = false, forum = false) {
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: application } });
  const redisUrl = "redis://127.0.0.1:1";
  const socket = new RedisClient(redisUrl);
  const ids = new Set<string>();
  const redis = {
    ...redisClient(socket),
    async sadd(key: string, ...members: string[]) {
      for (const id of members) ids.add(key + id);
      return members.length;
    },
    async srem(key: string, ...members: string[]) {
      for (const id of members) ids.delete(key + id);
      return members.length;
    },
    async sismember(key: string, id: string) {
      return Number(ids.has(key + id));
    },
  };
  const context: CommunityContext = {
    client,
    redis,
    reporter: { emit() {}, captureDefect() {} },
    renew: async () => true,
    config: {
      DISCORD_BOT_CLIENT_ID: application,
      DISCORD_BOT_TOKEN: "bot-fixture",
      DISCORD_CHANNEL_IDS: forum
        ? [pilot.parent, DISCORD_IDS.channels.COMMIT_OVERFLOW]
        : [pilot.parent],
      ORGANIZER_CHANNEL_IDS: privateRoom ? [pilot.parent] : [],
      WACK_CHANNEL_POLICY: privateRoom
        ? {
            [pilot.parent]: {
              environment: "organizer",
              initiative: "off",
              memory: "ephemeral",
              capabilities: ["public.read", "public.create", "organization.write"],
              cooldownSeconds: 0,
              dailyBudget: 0,
            },
          }
        : {},
      AGENT_URL: "http://127.0.0.1:3000",
      REDIS_URL: redisUrl,
      AGENT_INGRESS_SECRET: "identity-fixture",
    },
  };
  const registry = commands(context);
  return {
    context,
    client,
    registry,
    ids,
    async run(input: Input, admitted = true) {
      const command = registry.find((candidate) => candidate.builder.name === input.command);
      if (!command) return panic("Command missing");
      const { item, replies } = interaction(client, input);
      const result = await command.execute(item, { renew: async () => admitted });
      expect(Result.isOk(result)).toBe(true);
      return replies;
    },
    async [Symbol.asyncDispose]() {
      socket.close();
      await client.destroy();
    },
  };
}

test.serial.each(["reader", "publisher", "both"] as const)(
  "Commit Overflow scopes reads and publishing independently with %s credentials",
  async (mode) => {
    using cleanup = new DisposableStack();
    const reader = "r".repeat(32);
    const publisher = "w".repeat(32);
    if (mode !== "reader") process.env.COMMIT_OVERFLOW_SECRET = publisher;
    if (mode !== "publisher") process.env.COMMIT_OVERFLOW_READER_SECRET = reader;
    const read = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        season: "2026",
        start: "2026-12-21",
        end: "2027-01-12",
        today: "2026-12-25",
        goal: 10,
        badge: 10,
        projects: 1,
        builderDays: 3,
        updates: 4,
        badges: 0,
        activity: [],
        page: SITE,
      }),
    );
    cleanup.defer(() => read.mockRestore());
    await using app = fixture(false, true);
    const command = "commit-overflow";
    const replies = await app.run({ command, subcommand: "progress" });
    expect(replies[1]).toMatchObject({ content: expect.stringContaining("3/10 builder-days") });
    const notices = await app.run({ command, subcommand: "notifications" });
    const enabled = mode !== "reader";
    expect(notices[1]).toMatchObject({
      content: expect.stringContaining(enabled ? "will ping" : "only to this bot"),
    });
    const registration = commitOverflow(app.context);
    expect(registration.events.length > 0).toBe(enabled);
    expect(registration.schedules.length > 0).toBe(enabled);
    expect(read).toHaveBeenCalledTimes(1);
    const request = read.mock.calls[0];
    const headers = new Headers(request?.[1]?.headers);
    const body = JSON.stringify({ action: "community" });
    expect(request?.[0]).toBe(SITE + "/api/discord");
    expect(request?.[1]?.body).toBe(body);
    const stamp = Number(headers.get("x-commit-time"));
    const key = mode === "publisher" ? publisher : reader;
    expect(headers.get("x-commit-signature")).toBe(
      signedRequest(body, key, stamp).headers["x-commit-signature"],
    );
  },
);

test("registration and runtime agree even when external providers are missing", async () => {
  await using app = fixture();
  const dry = await registerCommands([], {});
  expect(dry).toMatchObject({
    value: { names: app.registry.map((x) => x.builder.name), changed: [] },
  });
  expect(await app.run({ command: "ping" })).toEqual([expect.stringContaining("gateway")]);
  for (const command of ["badge", "phack", "image-drop", "hack-night"]) {
    expect(await app.run({ command })).toEqual([
      {
        content: expect.any(String),
        flags: MessageFlags.Ephemeral,
      },
    ]);
    expect(await app.run({ command }, false)).toEqual([]);
  }
});

test("the pilot confirms only the speaker's own consent privately", async () => {
  await using app = fixture();
  const run = (subcommand: string, user = pilot.owner, active = true) =>
    app.run({ command: "privacy", user, subcommand }, active);
  const hidden = { flags: MessageFlags.Ephemeral };
  expect(await run("view")).toEqual([hidden, expect.stringContaining("**opted out**")]);
  expect(await run("opt-in", pilot.owner, false)).toEqual([hidden]);
  expect(app.ids.size).toBe(0);
  expect(await run("opt-in")).toEqual([hidden, expect.stringContaining("**opted in**")]);
  expect(await run("view", "100000000000000009")).toEqual([
    hidden,
    expect.stringContaining("**opted out**"),
  ]);
  expect(await run("opt-out")).toEqual([hidden, expect.stringContaining("only to Wack Devver")]);
  expect(await run("view")).toEqual([hidden, expect.stringContaining("**opted out**")]);
});

test("an assigned organizer room can rehearse image drops without a public CMS", async () => {
  process.env.WACK_HACK_NIGHT_CHANNEL_ID = pilot.parent;
  await using app = fixture(true);
  const response = await app.run({ command: "image-drop", destination: "bad label" });
  expect(response).toEqual([
    { flags: MessageFlags.Ephemeral },
    { content: expect.stringContaining("event slug"), allowedMentions: { parse: [] } },
  ]);
});

test("a reused token or a different shortener origin never installs a writer", async () => {
  for (const [token, url] of [
    ["bot-fixture", "https://phack.rs"],
    ["identity-fixture", "https://phack.rs"],
    ["dedicated", "https://phack.rs.example.org"],
  ] as const) {
    process.env.PHACK_TOKEN = token;
    process.env.PHACK_URL = url;
    await using app = fixture();
    expect(await app.run({ command: "phack", destination: "invalid" })).toEqual([
      {
        content: expect.stringContaining("dedicated phack.rs connection"),
        flags: MessageFlags.Ephemeral,
      },
    ]);
  }
});

test("short links reject role loss, embedded credentials, unsafe URLs and invalid slugs", async () => {
  await using app = fixture();
  const calls: string[] = [];
  const writer: PhackLinkWriter = {
    create: async (slug) => {
      calls.push(slug);
      return Result.ok({ kind: "created", slug });
    },
  };
  const run = (fields: Omit<Input, "command">, permitted = true) =>
    createShortLink(interaction(app.client, { command: "phack", ...fields }).item, writer, {
      renew: async () => permitted,
    });
  expect(Result.isError(await run({ member: true }))).toBe(true);
  expect(Result.isError(await run({}, false))).toBe(true);
  for (const destination of [
    "http://purduehackers.com/",
    "https://admin@purduehackers.com/",
    "invalid",
  ])
    expect(await run({ destination })).toMatchObject({
      value: expect.stringContaining("https://"),
    });
  for (const slug of ["api", "dashboard", "a/b", "a", "x".repeat(65)])
    expect(await run({ slug })).toMatchObject({ value: expect.stringContaining("2–64") });
  expect(calls).toHaveLength(0);
});

test("random links change slug only after a collision and keep uncertain results visible", async () => {
  await using app = fixture();
  const calls: string[] = [];
  const request = interaction(app.client, { command: "phack" }).item;
  const outcome = await createShortLink(
    request,
    {
      create: async (slug, destination) => {
        expect(destination).toBe(origin);
        calls.push(slug);
        if (calls.length === 1) return Result.ok({ kind: "exists", slug });
        return Result.ok({ kind: "unverified", slug });
      },
    },
    runtime,
  );
  expect(calls).toHaveLength(2);
  expect(outcome).toMatchObject({ value: expect.stringContaining("Check that link") });
  expect(outcome).toMatchObject({ value: expect.stringContaining("https://phack.rs/" + calls[1]) });
  const fixed = interaction(app.client, { command: "phack", slug: "workshop" }).item;
  const conflict = await createShortLink(
    fixed,
    {
      create: async (slug) => {
        calls.push(slug);
        return Result.ok({ kind: "exists", slug });
      },
    },
    runtime,
  );
  expect(conflict).toMatchObject({ value: expect.stringContaining("already exists") });
  expect(calls.slice(2)).toEqual(["workshop"]);
});

test("a malformed successful response triggers one verification read and reports the original slug", async () => {
  await using app = fixture();
  const attempts: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      attempts.push(request.method + " " + URL.parse(request.url)?.pathname);
      return Response.json({ accepted: true });
    },
  });
  const item = interaction(app.client, { command: "phack", slug: "hack-night" }).item;
  const writer = createPhackLinkWriter("fixture", server.url.origin, {
    async eval(_script, _keys, args) {
      if (args.length !== 1) return 1;
      const parsed = Result.try((): unknown => JSON.parse(String(args[0])));
      return Result.isOk(parsed) ? [1, parsed.value] : [];
    },
  });
  const result = await createShortLink(item, writer, runtime);
  expect(attempts).toEqual(["POST /api/links", "GET /api/links/hack-night"]);
  expect(result).toMatchObject({
    value: expect.stringContaining("couldn’t verify https://phack.rs/hack-night"),
  });
});

test.skipIf(!process.env.REDIS_TEST_URL)(
  "two Discord interaction IDs recover the first random slug without a second POST",
  async () => {
    await using app = fixture(true);
    const target = URL.parse(process.env.REDIS_TEST_URL ?? "");
    if (target?.protocol !== "redis:" || target.hostname !== "127.0.0.1")
      return panic("Use a disposable loopback REDIS_TEST_URL");
    const socket = new RedisClient(target.href);
    using _cleanup = { [Symbol.dispose]: () => socket.close() };
    const redis = redisClient(socket);
    const names = new Set<string>();
    await using _records = {
      async [Symbol.asyncDispose]() {
        if (names.size > 0) await socket.del(...names);
      },
    };
    const attempts: string[] = [];
    let visible = false;
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        attempts.push(request.method + " " + URL.parse(request.url)?.pathname);
        if (visible && request.method === "GET") return Response.json({ d: origin });
        return new Response("Unconfirmed", { status: 503 });
      },
    });
    const writer = () =>
      createPhackLinkWriter("fixture", server.url.origin, {
        eval(script, addresses, args) {
          for (const slot of addresses) names.add(slot);
          return redis.eval(script, addresses, args);
        },
      });
    const first = interaction(app.client, {
      command: "phack",
      destination: "https://PURDUEHACKERS.com",
    }).item;
    const second = interaction(app.client, { command: "phack", destination: origin }).item;
    expect(first.id).not.toBe(second.id);
    const result = await createShortLink(first, writer(), runtime);
    const read = attempts[1] ?? "";
    expect(read).toMatch(/^GET \/api\/links\/[a-z0-9]{8}$/u);
    const link = "https://phack.rs/" + read.slice(-8);
    expect(result).toMatchObject({ value: expect.stringContaining("couldn’t verify " + link) });
    expect(names.size).toBe(2);
    const original = new Set(names);
    for (const slot of names) {
      expect(await redis.pttl(slot)).toBe(-1);
      expect(await redis.get(slot)).toMatchObject({ state: "unknown", slug: read.slice(-8) });
    }
    visible = true;
    expect(await createShortLink(second, writer(), runtime)).toMatchObject({
      value: expect.stringContaining(link + " already points"),
    });
    expect(attempts).toEqual(["POST /api/links", read, read]);
    for (const slot of names) {
      if (!original.has(slot)) {
        expect(await redis.exists(slot)).toBe(0);
        continue;
      }
      expect(await redis.pttl(slot)).toBeGreaterThan(0);
      expect(await redis.get(slot)).toMatchObject({ state: "confirmed", slug: read.slice(-8) });
    }
  },
);
