/** @fileoverview Exercise the Discord delivery loop against local Eve and Redis endpoints. */

import { expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, Client, Message, type MessageCreateOptions } from "discord.js";

import { Discord } from "../gateway/discord.ts";
import { Ledger } from "../gateway/ledger.ts";
import * as router from "../gateway/route.ts";
import { checkBinding } from "../gateway/work.ts";
import { guildId } from "../lib/access.ts";
import { operation } from "../lib/wire.ts";

const bot = "100000000000000001";
const parent = "100000000000000002";
const source = "100000000000000003";
const url = process.env.REDIS_TEST_URL;

test("gateway health uses an authenticated read outside any human session", async () => {
  const secret = crypto.randomUUID();
  const seen: string[] = [];
  using endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("Unauthorized", { status: 401 });
      const body = await Result.tryPromise(() => request.json());
      const parsed = operation.safeParse(Result.isOk(body) ? body.value : {});
      if (!parsed.success) return new Response("Bad input", { status: 400 });
      const probe = parsed.data;
      seen.push(probe.action);
      expect(probe).toEqual({
        action: "read",
        source: bot,
        owner: bot,
        parent: bot,
        thread: bot,
        organizer: false,
        session: "binding-check",
      });
      return Response.json(
        seen.length === 1 ? { kind: "lost" } : { kind: "pending", session: "other" },
      );
    },
  });
  const config = {
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: [parent],
    REDIS_URL: "redis://127.0.0.1",
    EVE_SERVICE_URL: endpoint.url.href,
    AGENT_INGRESS_SECRET: secret,
  };
  expect(await checkBinding(config)).toBe(true);
  expect(await checkBinding(config)).toBe(false);
  expect(await checkBinding({ ...config, AGENT_INGRESS_SECRET: crypto.randomUUID() })).toBe(false);
  expect(seen).toEqual(["read", "read"]);
});

function fixture() {
  const decision = spyOn(router, "route").mockResolvedValue({
    kind: "work",
    title: "Compare events",
  });
  const target = url && URL.parse(url);
  if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  const redis = new RedisClient(target.href);
  const namespace = crypto.randomUUID();
  const ledger = new Ledger(redis, namespace);
  const client = new Client<true>({ intents: [] });
  const paints: MessageCreateOptions[] = [];
  const member = { roles: { cache: new Set() } };
  const thread = {
    id: "100000000000000004",
    name: "Workshop planning",
    parentId: parent,
    guildId,
    guild: {
      members: {
        fetch: async ({ user }: { user: string }) => ({ ...member, id: user }),
        resolve: () => member,
      },
    },
    type: ChannelType.PublicThread,
    isThread: () => true,
    isSendable: () => true,
    permissionsFor: () => ({ has: () => true }),
    sendTyping: async () => {},
    async send(payload: MessageCreateOptions) {
      paints.push(payload);
      return { id: "100000000000000009" };
    },
  };
  Object.assign(client, { user: { id: bot } });
  Object.assign(client.channels, {
    resolve: () => thread,
    fetch: async (id: string) =>
      id === parent
        ? { ...thread, id: parent, type: ChannelType.GuildText, isThread: () => false }
        : thread,
  });
  // Discord constructs messages internally. Use its runtime parser without opening a websocket.
  const message = Reflect.construct(Message, [
    client,
    {
      id: source,
      guild_id: guildId,
      channel_id: thread.id,
      content: `<@${bot}> compare events`,
      mentions: [{ id: bot, username: "Wack", bot: true }],
      author: { id: "100000000000000005", username: "member", bot: false },
    },
  ]);
  if (!(message instanceof Message)) return panic("Invalid Discord fixture");
  Object.assign(thread, { messages: { fetch: async () => message } });
  return {
    client,
    ledger,
    message,
    paints,
    redisUrl: target.href,
    async [Symbol.asyncDispose]() {
      decision.mockRestore();
      await client.destroy();
      await ledger.release();
      const keys = await redis.keys("{" + namespace + "}:*");
      if (keys.length) await redis.del(...keys);
      redis.close();
    },
  };
}

test.skipIf(!url)("replay and recovery produce one terminal thread reply", async () => {
  await using box = fixture();
  const calls: string[] = [];
  const secret = crypto.randomUUID();
  using endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("Unauthorized", { status: 403 });
      const input = await Result.tryPromise(() => request.json());
      const body = operation.safeParse(Result.isOk(input) ? input.value : {});
      if (!body.success) return new Response("Bad input", { status: 400 });
      calls.push(body.data.action + " " + URL.parse(request.url)?.pathname);
      return Response.json(
        body.data.action === "start"
          ? { kind: "pending", session: "session", turn: "turn" }
          : { kind: "answer", text: "Friday at 8. @everyone" },
      );
    },
  });
  const settings = {
    DISCORD_BOT_TOKEN: "test",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: [parent],
    REDIS_URL: box.redisUrl,
    EVE_SERVICE_URL: endpoint.url.href,
    AGENT_INGRESS_SECRET: secret,
  };
  const gateway = new Discord(box.client, settings, box.ledger);
  expect(await box.ledger.acquire()).toBe(true);
  await gateway.receive(box.message);
  await gateway.receive(box.message);
  expect(calls).toEqual(["start /discord"]);
  expect(box.paints).toEqual([]);
  const successor = new Discord(box.client, settings, box.ledger);
  await successor.sweep();
  await successor.drain();
  expect(await box.ledger.entries()).toEqual([]);
  await gateway.receive(box.message);
  expect(calls).toEqual(["start /discord", "read /discord"]);
  expect(box.paints).toEqual([
    {
      content: "Friday at 8. @everyone",
      allowedMentions: { parse: [], repliedUser: false },
      nonce: source,
      enforceNonce: true,
      reply: { messageReference: source, failIfNotExists: true },
    },
  ]);
});

test.skipIf(!url)("a slow Redis reservation cannot extend the nonce window", async () => {
  await using box = fixture();
  using cleanup = new DisposableStack();
  const gateway = new Discord(
    box.client,
    {
      DISCORD_BOT_TOKEN: "test",
      DISCORD_BOT_CLIENT_ID: bot,
      DISCORD_CHANNEL_IDS: [parent],
      REDIS_URL: box.redisUrl,
      EVE_SERVICE_URL: "http://127.0.0.1:3000",
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
    },
    box.ledger,
  );
  const beginning = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(beginning + 89_000);
  cleanup.defer(() => clock.mockRestore());
  const replace = box.ledger.replace.bind(box.ledger);
  const delayed = spyOn(box.ledger, "replace").mockImplementation(async (...args) => {
    const saved = await replace(...args);
    clock.mockReturnValue(beginning + 91_000);
    return saved;
  });
  cleanup.defer(() => delayed.mockRestore());
  expect(await box.ledger.acquire()).toBe(true);
  const raw = JSON.stringify({
    phase: "paint",
    parent,
    source,
    owner: box.message.author.id,
    organizer: false,
    channel: box.message.channelId,
    thread: box.message.channelId,
    text: "Already sent",
    at: beginning,
    attempt: beginning,
  });
  expect(await box.ledger.admit(source, raw)).toBe(true);
  expect(await gateway.sweep()).toBe(true);
  await gateway.drain();
  expect(delayed).toHaveBeenCalledTimes(1);
  expect(box.paints).toHaveLength(0);
  expect(await box.ledger.outcome(source)).toBe("uncertain");
  expect(await box.ledger.entries()).toEqual([]);
});
