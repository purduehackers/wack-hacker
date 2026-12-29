/** @fileoverview Use Discord's interaction parser and isolated permission reads without a network connection. */
import { beforeEach, expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  AutocompleteInteraction,
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  InteractionType,
  MessageFlags,
  SlashCommandBuilder,
  SnowflakeUtil,
} from "discord.js";

import { DISCORD_IDS } from "../../gateway/community/core/discord/index.ts";
import { Transient } from "../../gateway/community/core/errors.ts";
import type { SlashCommand } from "../../gateway/community/framework/commands.ts";
import { dispatch } from "../../gateway/community/framework/dispatch.ts";
import { Ledger } from "../../gateway/ledger.ts";
import type { Settings } from "../../gateway/settings.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import { bot, pilot, usePolicyFixture } from "../policy-fixture.ts";

usePolicyFixture();
const { owner, parent, thread } = pilot;
const peer = "100000000000000009";
const admin = DISCORD_IDS.roles.ADMIN;
const config: Settings = {
  DISCORD_BOT_CLIENT_ID: bot,
  DISCORD_BOT_TOKEN: "fixture",
  DISCORD_CHANNEL_IDS: [parent],
  ORGANIZER_CHANNEL_IDS: [parent],
  REDIS_URL: "redis://127.0.0.1:6379",
  AGENT_URL: "http://127.0.0.1:3000",
  AGENT_INGRESS_SECRET: "fixture",
  WACK_CHANNEL_POLICY: {
    [parent]: {
      environment: "organizer",
      capabilities: ["organization.read", "organization.write", "public.read", "public.create"],
      cooldownSeconds: 60,
      dailyBudget: 1,
      initiative: "off",
      memory: "ephemeral",
    },
  },
};
const open: Settings = { ...config, ORGANIZER_CHANNEL_IDS: [], WACK_CHANNEL_POLICY: {} };

beforeEach(() => {
  process.env.WACK_CHANNEL_POLICY = JSON.stringify(config.WACK_CHANNEL_POLICY);
});

interface Example {
  source?: "autocomplete" | "button";
  target?: string;
  parentId?: string;
  age?: number;
  author?: string;
}

function parse(
  client: Client<true>,
  replies: unknown[],
  defer: (id: string, payload: unknown) => void,
) {
  return function (name: string, example: Example = {}) {
    const id = SnowflakeUtil.generate({ timestamp: Date.now() - (example.age ?? 0) }).toString();
    const channelId = example.parentId ? thread : parent;
    const button = example.source === "button";
    const auto = example.source === "autocomplete";
    const kind = button
      ? ButtonInteraction
      : auto
        ? AutocompleteInteraction
        : ChatInputCommandInteraction;
    const payload = {
      type: button
        ? InteractionType.MessageComponent
        : auto
          ? InteractionType.ApplicationCommandAutocomplete
          : InteractionType.ApplicationCommand,
      entitlements: [],
      authorizing_integration_owners: { 0: guildId },
      channel: { id: channelId },
      guild_id: guildId,
      application_id: bot,
      id,
      member: {
        user: { id: owner, bot: false, username: "caller" },
        roles: [admin, organizerRole],
      },
      data: {
        type: ApplicationCommandType.ChatInput,
        name,
        component_type: ComponentType.Button,
        custom_id: name + ":one",
        options: example.target
          ? [{ name: "user", type: ApplicationCommandOptionType.User, value: example.target }]
          : [],
      },
      message: {
        author: { id: example.author ?? bot, bot: true, username: "app" },
        id,
        channel_id: channelId,
        guild_id: guildId,
      },
    };
    const item = Reflect.construct(kind, [client, payload]);
    if (!(
      item instanceof ButtonInteraction ||
      item instanceof ChatInputCommandInteraction ||
      item instanceof AutocompleteInteraction
    ))
      return panic("Malformed interaction");
    Object.defineProperty(item, "channel", {
      value: {
        id: channelId,
        parentId: example.parentId,
        guildId,
        type: example.parentId ? ChannelType.PublicThread : ChannelType.GuildText,
        isThread: () => !!example.parentId,
        isDMBased: () => false,
      },
    });
    const respond = async (message: unknown) => {
      replies.push(message);
    };
    Object.assign(item, {
      reply: respond,
      followUp: respond,
      respond,
      editReply: respond,
      async deferReply(payload: unknown) {
        defer(id, payload);
        Object.assign(item, { deferred: true, ephemeral: true });
      },
    });
    return item;
  };
}

function fixture() {
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: bot } });
  const replies: unknown[] = [];
  const calls: string[] = [];
  const claims = new Set<string>();
  const roles: string[] = [organizerRole];
  const state = { active: true, private: true };
  const registry = [
    "ping",
    "badge",
    "privacy",
    "commit-overflow",
    "phack",
    "hack-night",
    "image-drop",
  ].map((name): SlashCommand => ({
    builder: new SlashCommandBuilder().setName(name),
    async execute() {
      calls.push(name);
      return Result.ok();
    },
    async button() {
      calls.push(name + " button");
    },
    async autocomplete() {
      calls.push(name + " autocomplete");
      return Result.ok();
    },
  }));
  const ledger = {
    async renew() {
      return state.active;
    },
    async cas(key: string, before: string | undefined, _value: string, ttl: number) {
      expect(before).toBeUndefined();
      expect(ttl).toBe(86_400);
      if (!state.active || claims.has(key)) return false;
      claims.add(key);
      return true;
    },
  };
  async function read(path: string) {
    if (path === "/users/@me") return { id: bot, bot: true };
    if (path.endsWith("/roles"))
      return [guildId, admin, organizerRole].map((id) => ({ id, permissions: "1024" }));
    if (path.endsWith("/members/" + owner)) return { user: { id: owner }, roles };
    if (path === "/channels/" + thread)
      return { id: thread, parent_id: parent, guild_id: guildId, type: 11 };
    return {
      id: parent,
      guild_id: guildId,
      type: 0,
      permission_overwrites: [
        { id: guildId, type: 0, allow: "0", deny: state.private ? "1024" : "0" },
        { id: organizerRole, type: 0, allow: "1024", deny: "0" },
      ],
    };
  }

  const acknowledgements: unknown[] = [];
  const entry = parse(client, replies, (id, payload) => {
    acknowledgements.push({ claimed: claims.has("command:" + id), payload });
  });
  return {
    acknowledgements,
    ledger,
    roles,
    state,
    registry,
    claims,
    calls,
    replies,
    entry,
    read,
    run: (input: ReturnType<typeof entry>, settings = config) =>
      dispatch(input, registry, settings, ledger, read),
    [Symbol.asyncDispose]: () => client.destroy(),
  };
}

test("public commands and badge controls each run once, even on duplicate interactions", async () => {
  await using box = fixture();
  for (const name of ["ping", "privacy", "badge", "commit-overflow"]) {
    const input = box.entry(name, { parentId: parent });
    await Promise.all([box.run(input, open), box.run(input, open)]);
  }
  const click = box.entry("badge", { source: "button", parentId: parent });
  await box.run(click, open);
  await box.run(click, open);
  expect(box.calls).toEqual(["ping", "privacy", "badge", "commit-overflow", "badge button"]);
  expect(box.acknowledgements).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("the gateway ignores expired, unrelated and out-of-scope interactions", async () => {
  await using box = fixture();
  await box.run(box.entry("eve", { source: "button" }));
  await box.run(box.entry("badge", { source: "button", author: peer }));
  await box.run(box.entry("ping", { parentId: peer }));
  await box.run(box.entry("ping", { age: 3100 }));
  await box.run(box.entry("ping"), { ...config, DISCORD_BOT_CLIENT_ID: peer });
  for (const mode of ["off", "shadow"] as const)
    await box.run(box.entry("ping"), { ...config, WACK_CONVERSATION: { [parent]: mode } });
  box.state.active = false;
  await box.run(box.entry("phack"));
  expect(box.claims.size).toBe(0);
  expect(box.acknowledgements).toEqual([]);
  expect(box.calls).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("organizer operations require current role, destination, grant and writer", async () => {
  await using box = fixture();
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  await box.run(box.entry("phack", { parentId: parent }));
  await box.run(box.entry("phack"), open);
  await box.run(box.entry("phack"), { ...config, WACK_CHANNEL_POLICY: {} });
  box.state.private = false;
  await box.run(box.entry("hack-night"));
  box.state.private = true;
  box.roles.length = 0;
  await box.run(box.entry("image-drop"));
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  expect(box.calls).toEqual(["image-drop autocomplete", "phack"]);
  expect(box.replies).toHaveLength(5);
  expect(box.replies.at(-1)).toEqual([]);
  expect(box.replies[0]).toMatchObject({ content: expect.stringContaining("permission") });
});

test("organizer commands acknowledge once after claim, before slow permission reads", async () => {
  await using box = fixture();
  const commands = ["phack", "hack-night", "image-drop", "commit-overflow"];
  box.roles.push(admin);
  const beforeRead: number[] = [];
  for (const name of commands) {
    const input = box.entry(name, { target: peer });
    await dispatch(input, box.registry, config, box.ledger, async (path) => {
      if (path === "/users/@me") {
        beforeRead.push(box.acknowledgements.length);
        Object.defineProperty(input, "createdTimestamp", { value: Date.now() - 4000 });
      }
      return box.read(path);
    });
  }
  expect(beforeRead).toEqual([1, 2, 3, 4]);
  expect(box.acknowledgements).toEqual(
    commands.map(() => ({ claimed: true, payload: { flags: MessageFlags.Ephemeral } })),
  );
  expect(box.calls).toEqual(commands);
});

test("failed acknowledgements and loss of the lease during authorization stop execution", async () => {
  await using box = fixture();
  const lost = box.entry("phack");
  Object.assign(lost, { deferReply: async () => panic("missing acknowledgement") });
  await box.run(lost);
  await box.run(lost);
  await dispatch(box.entry("image-drop"), box.registry, config, box.ledger, async (path) => {
    box.state.active = false;
    return box.read(path);
  });
  expect(box.claims.size).toBe(2);
  expect(box.acknowledgements).toHaveLength(1);
  expect(box.calls).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("a stale admin role cannot select another builder's project", async () => {
  await using box = fixture();
  await box.run(box.entry("commit-overflow", { target: owner }), open);
  await box.run(box.entry("commit-overflow", { target: peer }));
  box.roles.push(admin);
  await box.run(box.entry("commit-overflow", { target: peer }), open);
  await box.run(box.entry("commit-overflow", { target: peer }));
  expect(box.replies).toHaveLength(2);
  expect(box.calls).toEqual(["commit-overflow", "commit-overflow"]);
});

test("removing a write capability while the command is running prevents dispatch", async () => {
  await using box = fixture();
  box.registry.unshift({
    builder: new SlashCommandBuilder().setName("phack"),
    async execute(_input, runtime) {
      expect(await runtime?.renew()).toBe(true);
      process.env.WACK_CHANNEL_POLICY = "{}";
      expect(await runtime?.renew()).toBe(false);
      box.calls.push("checked");
      return Result.ok();
    },
  });
  await box.run(box.entry("phack"));
  expect(box.calls).toEqual(["checked"]);
});

test("a role revoked mid-command prevents a delayed write, and failure notices contain no secrets", async () => {
  await using box = fixture();
  box.registry.unshift({
    builder: new SlashCommandBuilder().setName("phack"),
    async execute(input, runtime) {
      box.roles.length = 0;
      if (await runtime?.renew()) box.calls.push("write");
      expect(input.deferred).toBe(true);
      return Result.err(new Transient({ operation: "write", detail: "private data" }));
    },
  });
  await box.run(box.entry("phack"));
  expect(box.calls).toEqual([]);
  expect(box.replies).toHaveLength(1);
  expect(box.replies[0]).toMatchObject({ content: expect.stringContaining("confirm") });
  expect(JSON.stringify(box.replies)).not.toContain("private data");
});

const redisUrl = process.env.REDIS_TEST_URL;
test.skipIf(!redisUrl)(
  "the next writer cannot repeat a command after losing its acknowledgement",
  async () => {
    const target = redisUrl && URL.parse(redisUrl);
    if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
      return panic("Use a disposable loopback REDIS_TEST_URL");
    await using box = fixture();
    await using cleanup = new AsyncDisposableStack();
    const redis = new RedisClient(target.href);
    const namespace = crypto.randomUUID();
    const first = new Ledger(redis, namespace);
    const next = new Ledger(redis, namespace);
    const input = box.entry("phack");
    cleanup.defer(async () => {
      await first.release();
      await next.release();
      await redis.del("{" + namespace + "}:pending:done:state:command:" + input.id);
      redis.close();
    });
    expect(await first.acquire()).toBe(true);
    await dispatch(input, box.registry, config, first, box.read);
    await first.release();
    expect(await next.acquire()).toBe(true);
    await dispatch(input, box.registry, config, next, box.read);
    await dispatch(box.entry("phack"), box.registry, config, first, box.read);
    expect(await next.read("command:" + input.id)).toBe("claimed");
    expect(box.calls).toEqual(["phack"]);
  },
);
