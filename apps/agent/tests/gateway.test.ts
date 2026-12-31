/** @fileoverview Exercise the Discord delivery loop against local Eve and Redis endpoints. */

import { expect, spyOn, test } from "bun:test";

import { wackDevverId, wackHackerId } from "@wack/discord/constants.ts";
import { canUseBot, stagingDenied } from "@wack/discord/staging.ts";
import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import {
  ChannelType,
  Client,
  Message,
  MessageFlags,
  MessageType,
  type MessageCreateOptions,
} from "discord.js";

import { Discord } from "../gateway/discord.ts";
import { Ledger } from "../gateway/ledger.ts";
import * as router from "../gateway/route.ts";
import { settings } from "../gateway/settings.ts";
import { checkBinding } from "../gateway/work.ts";
import { guildId, organizerRole } from "../lib/access.ts";
import { operation } from "../lib/wire.ts";

const bot = "100000000000000001";
const parent = "100000000000000002";
const source = "100000000000000003";
const url = process.env.REDIS_TEST_URL;

function staging(whitelist?: string) {
  const result = settings.safeParse({
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: parent,
    VERCEL_TARGET_ENV: "staging",
    STAGING_WHITELIST: whitelist,
    REDIS_URL: "redis://127.0.0.1",
    EVE_SERVICE_URL: "http://127.0.0.1:2000",
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
  });
  return result.success ? result.data : panic("Invalid staging settings");
}

test("staging admits exact Discord IDs only, even when Vercel metadata is absent", () => {
  const actor = "100000000000000005";
  for (const value of [undefined, "", " ", "*", actor + ",*", "<@" + actor + ">", actor + "1"]) {
    const config = staging(value);
    expect(canUseBot(config, actor)).toBe(false);
    expect(
      canUseBot(
        { ...config, VERCEL_TARGET_ENV: undefined, DISCORD_BOT_CLIENT_ID: wackDevverId },
        actor,
      ),
    ).toBe(false);
    expect(
      canUseBot(
        { ...config, VERCEL_TARGET_ENV: "production", DISCORD_BOT_CLIENT_ID: wackHackerId },
        actor,
      ),
    ).toBe(true);
  }
  const config = staging(source + ", " + actor + " ");
  expect(canUseBot(config, actor)).toBe(true);
  expect(canUseBot(config, source)).toBe(true);
  expect(canUseBot(config, parent)).toBe(false);
});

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

function fixture(text = "compare events") {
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
      content: `<@${bot}> ${text}`,
      mentions: [{ id: bot, username: "Wack", bot: true }],
      author: { id: "100000000000000005", username: "member", bot: false },
    },
  ]);
  if (!(message instanceof Message)) return panic("Invalid Discord fixture");
  Object.assign(thread, { messages: { fetch: async () => message } });
  return {
    client,
    decision,
    member,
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

for (const pendingQuestion of [false, true])
  test.skipIf(!url)(
    "an organizer's stop survives a lost receipt " +
      (pendingQuestion ? "on a question" : "in a thread"),
    async () => {
      const text = "stop doing whatever you're doing";
      await using box = fixture(text);
      box.member.roles.cache.add(organizerRole);
      box.decision.mockResolvedValue({ kind: "stop" });
      const thread = box.message.channelId;
      const task = {
        phase: "running",
        parent,
        channel: thread,
        thread,
        owner: "100000000000000006",
        source: "100000000000000000",
        session: "session",
        turn: "turn",
        at: Date.now(),
        organizer: false,
        objective: "Transcribe the recording",
        prompt: pendingQuestion ? "ab".repeat(32) : undefined,
        notices: { at: Date.now(), sent: [] },
      };
      const stops: unknown[] = [];
      using endpoint = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const input = await Result.tryPromise(() => request.json());
          const body = operation.safeParse(Result.isOk(input) ? input.value : {});
          if (!body.success) return new Response("Bad input", { status: 400 });
          const op = body.data;
          const pending = { kind: "pending", session: task.session, turn: task.turn };
          if (op.action === "read") return Response.json(pending);
          stops.push(op);
          if (stops.length === 1) return new Response("Unavailable", { status: 503 });
          return Response.json({
            ...pending,
            progress: {
              phase: "cancellation-requested",
              revision: 1,
              changes: 0,
              blocked: false,
              updatedAt: Date.now(),
              milestones: [],
            },
          });
        },
      });
      const settings = {
        DISCORD_BOT_TOKEN: "test",
        DISCORD_BOT_CLIENT_ID: bot,
        DISCORD_CHANNEL_IDS: [parent],
        REDIS_URL: box.redisUrl,
        EVE_SERVICE_URL: endpoint.url.href,
        AGENT_INGRESS_SECRET: crypto.randomUUID(),
      };
      expect(await box.ledger.acquire()).toBe(true);
      expect(await box.ledger.admit(task.source, JSON.stringify(task))).toBe(true);
      if (task.prompt) {
        const messageId = "100000000000000001";
        Object.assign(box.message, {
          type: MessageType.Reply,
          reference: { messageId, channelId: thread },
        });
        expect(
          await box.ledger.cas("question-message:" + messageId, undefined, task.prompt, 60),
        ).toBe(true);
      }
      const gateway = new Discord(box.client, settings, box.ledger);
      await gateway.receive(box.message);
      await gateway.drain();
      expect(box.decision.mock.calls[0]?.[0]).toBe(text);
      expect(stops).toEqual([
        {
          action: "stop",
          actor: box.message.author.id,
          owner: task.owner,
          source: task.source,
          parent,
          thread,
          session: task.session,
          turn: task.turn,
          organizer: false,
        },
      ]);
      expect(box.paints).toHaveLength(0);
      const successor = new Discord(box.client, settings, box.ledger);
      await successor.sweep();
      await successor.drain();
      expect(stops[1]).toEqual(stops[0]);
      expect(box.decision).toHaveBeenCalledTimes(1);
      expect(box.paints.map((post) => post.content)).toEqual(["I requested a stop."]);
    },
  );

test.skipIf(!url)(
  "Devver denies direct requests once and ignores ordinary conversation",
  async () => {
    await using box = fixture();
    const gateway = new Discord(box.client, staging(), box.ledger);
    expect(await box.ledger.acquire()).toBe(true);
    const denied = box.message;
    await Promise.all([gateway.receive(denied), gateway.receive(denied)]);
    expect(box.paints).toEqual([
      {
        content: "You’re not on the staging whitelist. Use Wack Hacker instead.",
        allowedMentions: { parse: [], repliedUser: false },
        nonce: source,
        enforceNonce: true,
        reply: { messageReference: source, failIfNotExists: true },
      },
    ]);
    const next = "100000000000000010";
    Object.assign(denied, { id: next, content: "hey everyone" });
    denied.mentions.users.clear();
    expect(await gateway.receive(denied)).toBe(false);
    expect(box.paints).toHaveLength(1);
    const prompt = "100000000000000011";
    Object.assign(denied, {
      type: MessageType.Reply,
      reference: { messageId: prompt, channelId: denied.channelId },
    });
    expect(await box.ledger.cas("question-message:" + prompt, undefined, "ab".repeat(32), 60)).toBe(
      true,
    );
    expect(await gateway.receive(denied)).toBe(false);
    expect(box.paints[1]).toMatchObject({ content: stagingDenied, nonce: next });
    expect(await box.ledger.entries()).toEqual([]);
    expect(box.decision).not.toHaveBeenCalled();
  },
);

test.skipIf(!url)("a listed member can still ask Devver a question", async () => {
  await using box = fixture();
  const gateway = new Discord(box.client, staging(box.message.author.id), box.ledger);
  expect(await box.ledger.acquire()).toBe(true);
  box.decision.mockResolvedValue({ kind: "reply", text: "Hello!" });
  expect(await gateway.receive(box.message)).toBe(true);
  await gateway.drain();
  expect(box.paints[0]?.content).toBe("Hello!");
});

test.skipIf(!url)("a staging restart retires queued requests from removed users", async () => {
  await using box = fixture();
  const gateway = new Discord(box.client, staging(), box.ledger);
  expect(await box.ledger.acquire()).toBe(true);
  const raw = JSON.stringify({
    phase: "received",
    source,
    parent,
    channel: box.message.channelId,
    owner: box.message.author.id,
    at: Date.now(),
  });
  expect(await box.ledger.admit(source, raw)).toBe(true);
  await gateway.sweep();
  await gateway.drain();
  expect(await box.ledger.outcome(source)).toBe("retired");
  expect(box.paints).toHaveLength(0);
});

function recapWorker(started: number, redisUrl: string) {
  const step = {
    revision: 4,
    updatedAt: started + 7000,
    changes: 0,
    phase: "running",
    blocked: false,
    milestones: ["cms", "discord"].map((activity) => ({
      activity,
      state: "confirmed",
      at: started + 7000,
    })),
  };
  const task = { done: false };
  const starts: unknown[] = [];
  const calls: string[] = [];
  const secret = crypto.randomUUID();
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("Unauthorized", { status: 403 });
      const input = await Result.tryPromise(() => request.json());
      const body = operation.safeParse(Result.isOk(input) ? input.value : {});
      if (!body.success) return new Response("Bad input", { status: 400 });
      if (body.data.action === "start") starts.push(body.data);
      calls.push(body.data.action + " " + URL.parse(request.url)?.pathname);
      return Response.json(
        task.done
          ? { kind: "answer", text: "Friday at 8. @everyone" }
          : {
              kind: "pending",
              session: "session",
              turn: "turn",
              progress: body.data.action === "read" ? step : undefined,
            },
      );
    },
  });
  const settings = {
    DISCORD_BOT_TOKEN: "test",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: [parent],
    REDIS_URL: redisUrl,
    EVE_SERVICE_URL: endpoint.url.href,
    AGENT_INGRESS_SECRET: secret,
  };
  return {
    calls,
    starts,
    settings,
    task,
    step,
    [Symbol.asyncDispose]() {
      return endpoint.stop(true);
    },
  };
}

test.skipIf(!url)("recap decisions survive restarts and expire at delivery", async () => {
  await using box = fixture();
  using cleanup = new DisposableStack();
  box.decision.mockResolvedValue({ kind: "work", title: "Compare events", recap: true });
  const review = spyOn(router, "report")
    .mockResolvedValueOnce("I checked both event listings.")
    .mockResolvedValue("I found the event discussion.");
  cleanup.defer(() => review.mockRestore());
  const started = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(started);
  cleanup.defer(() => clock.mockRestore());
  await using worker = recapWorker(started, box.redisUrl);
  const { calls, settings, step, task } = worker;
  const gateway = new Discord(box.client, settings, box.ledger);
  const poll = async (worker: Discord, elapsed: number) => {
    clock.mockReturnValue(started + elapsed);
    await worker.sweep();
    await worker.drain();
  };
  expect(await box.ledger.acquire()).toBe(true);
  await gateway.receive(box.message);
  await gateway.receive(box.message);
  expect(calls).toEqual(["start /discord"]);
  expect(box.paints.map((post) => post.content)).toEqual(["I'll compare events."]);
  await poll(gateway, 8000);
  expect(box.paints[1]?.content).toBe("I checked both event listings.");
  review.mockResolvedValueOnce("");
  step.revision += 1;
  step.updatedAt = started + 9000;
  step.milestones.push({ activity: "web", state: "confirmed", at: step.updatedAt });
  await poll(gateway, 9000);
  const successor = new Discord(box.client, settings, box.ledger);
  for (const elapsed of [26_000, 43_000, 80_000, 180_000]) {
    await poll(successor, elapsed);
    expect(box.paints).toHaveLength(2);
  }
  expect(review).toHaveBeenCalledTimes(2);
  step.revision += 1;
  step.updatedAt = started + 181_000;
  step.milestones.push({ activity: "history", state: "confirmed", at: step.updatedAt });
  await poll(successor, 181_000);
  expect(review.mock.calls[2]?.[0].previous).toBe("I checked both event listings.");
  expect(box.paints.map((post) => post.content)).toEqual([
    "I'll compare events.",
    "I checked both event listings.",
    "I found the event discussion.",
  ]);
  for (const post of box.paints) {
    expect(post.flags).toBe(MessageFlags.SuppressNotifications);
    expect(post.allowedMentions).toEqual({ parse: [], repliedUser: false });
  }
  const pending = Promise.withResolvers<string>();
  const reviewing = Promise.withResolvers<void>();
  review.mockImplementationOnce(() => {
    reviewing.resolve();
    return pending.promise;
  });
  step.revision += 1;
  step.updatedAt += 100;
  step.milestones.push({ activity: "history", state: "confirmed", at: step.updatedAt });
  await successor.sweep();
  await reviewing.promise;
  task.done = true;
  await poll(gateway, 182_000);
  expect(await box.ledger.entries()).toEqual([]);
  pending.resolve("A late update.");
  await successor.drain();
  await gateway.receive(box.message);
  expect(calls.filter((item) => item === "start /discord")).toHaveLength(1);
  expect(new Set(box.paints.map((post) => post.nonce)).size).toBe(4);
  expect(box.paints.slice(3)).toEqual([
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

test.skipIf(!url)(
  "independent work starts alongside a pending draft and keeps its own session on restart",
  async () => {
    await using box = fixture();
    const thread = box.message.channelId;
    const started = Date.now();
    await using worker = recapWorker(started, box.redisUrl);
    const draft = {
      phase: "running",
      parent,
      channel: thread,
      thread,
      owner: box.message.author.id,
      source: "100000000000000000",
      session: "draft",
      turn: "original",
      at: started,
      organizer: false,
      objective: "Draft outreach",
      progress: {
        phase: "waiting-for-approval",
        revision: 1,
        changes: 0,
        blocked: true,
        updatedAt: started,
        milestones: [],
      },
    };
    expect(await box.ledger.acquire()).toBe(true);
    expect(await box.ledger.admit(draft.source, JSON.stringify(draft))).toBe(true);
    const gateway = new Discord(box.client, worker.settings, box.ledger);
    await gateway.receive(box.message);
    await gateway.drain();
    const next = new Discord(box.client, worker.settings, box.ledger);
    await next.sweep();
    await next.drain();
    expect(worker.starts).toMatchObject([{ source, isolated: true }]);
    expect((await box.ledger.entries()).find(([id]) => id === draft.source)?.[1]).toBe(
      JSON.stringify(draft),
    );
    expect(box.paints.map((post) => post.content)).toEqual(["I'll compare events."]);
  },
);

test.skipIf(!url)("a queued recap that expires gets a visible answer after restart", async () => {
  await using box = fixture();
  await using worker = recapWorker(Date.now(), box.redisUrl);
  const job = {
    phase: "ready",
    source,
    owner: box.message.author.id,
    thread: box.message.channelId,
    channel: box.message.channelId,
    parent,
    organizer: false,
    at: Date.now() - 31 * 60_000,
    isolated: true,
    recap: true,
    objective: "Summarize events",
  };
  expect(await box.ledger.acquire()).toBe(true);
  expect(await box.ledger.admit(source, JSON.stringify(job))).toBe(true);
  for (let i = 0; i < 2; i += 1) {
    const gateway = new Discord(box.client, worker.settings, box.ledger);
    await gateway.sweep();
    await gateway.drain();
  }
  expect(worker.starts).toBeEmpty();
  expect(box.paints[0]?.content).toContain("expired");
});
