/** @fileoverview Restart the real Discord sweep after each Redis transition in the work graph. */

import { expect, spyOn, test } from "bun:test";

import { fixture } from "@wack/verification/redis.ts";
import { panic, Result } from "better-result";
import { ChannelType, Client, Message, type MessageCreateOptions } from "discord.js";
import { getSimplePaths } from "xstate/graph";

import { Discord } from "../../gateway/discord.ts";
import { Ledger } from "../../gateway/ledger.ts";
import * as router from "../../gateway/route.ts";
import { decode, type Received } from "../../gateway/work.ts";
import { guildId } from "../../lib/access.ts";
import { address, operation } from "../../lib/wire.ts";
import { work } from "./work.ts";

const redisTest = test.skipIf(!process.env.REDIS_TEST_URL);
const source = "100000000000000001";
const parent = "100000000000000002";
const channel = "100000000000000003";
const owner = "100000000000000004";
const bot = "100000000000000005";
const fragment = "100000000000000006";
const original: Received = { source, parent, channel, owner, at: Date.now(), phase: "received" };

/** Drop a successful Redis response to halt the sweep at the exact crash boundary. */
class Writer extends Ledger {
  readonly checkpoint = Promise.withResolvers<void>();
  interrupt: "replace" | "before-replace" | "finish" | undefined;

  override async replace(...args: Parameters<Ledger["replace"]>) {
    if (this.interrupt !== "before-replace") {
      const saved = await super.replace(...args);
      if (this.interrupt !== "replace") return saved;
    }
    this.checkpoint.resolve();
    return false;
  }

  override async finish(...args: Parameters<Ledger["finish"]>) {
    const saved = this.interrupt !== "finish" && (await super.finish(...args));
    this.checkpoint.resolve();
    return saved;
  }
}

function eve() {
  const calls: string[] = [];
  const starts: string[] = [];
  const secret = crypto.randomUUID();
  const next = { kind: "pending" };
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const raw = await Result.tryPromise(() => request.json());
      const input = operation.safeParse(Result.isOk(raw) ? raw.value : undefined);
      if (!input.success || request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("Invalid request", { status: 400 });
      calls.push(input.data.action);
      if (input.data.action === "start") starts.push(address(input.data) + "/" + input.data.source);
      if (next.kind === "waiting")
        return Response.json({
          kind: "pending",
          session: "s",
          turn: "t",
          progress: {
            phase: "waiting-for-approval",
            revision: 2,
            updatedAt: 2,
            milestones: [],
            changes: 0,
            blocked: true,
          },
        });
      if (next.kind === "pending")
        return Response.json({ kind: "pending", session: "s", turn: "t" });
      return Response.json(
        next.kind === "lost" ? { kind: "lost" } : { kind: "answer", text: "Done" },
      );
    },
  });
  return { calls, starts, secret, next, endpoint };
}

function transport(inline: boolean) {
  const decision = spyOn(router, "route").mockResolvedValue(
    inline ? { kind: "reply", text: "Okay" } : { kind: "work", title: "Research synth parts" },
  );
  const client = new Client<true>({ intents: [] });
  const sends: MessageCreateOptions[] = [];
  const sent = Promise.withResolvers<void>();
  const { calls, starts, secret, next, endpoint } = eve();
  Object.assign(client, { user: { id: bot } });
  const message = Reflect.construct(Message, [
    client,
    {
      id: source,
      channel_id: channel,
      guild_id: guildId,
      content: "<@" + bot + "> " + (inline ? "yes" : "Research synth parts"),
      author: { id: owner, username: "member", bot: false },
      mentions: [{ id: bot, username: "Wack", bot: true }],
    },
  ]);
  if (!(message instanceof Message)) return panic("Invalid message");
  const room = (id: string) => ({
    id,
    name: "workshop",
    guildId,
    parentId: parent,
    guild: {
      members: {
        fetch: async ({ user }: { user: string }) => ({ id: user, roles: { cache: new Set() } }),
      },
    },
    permissionsFor: () => ({ has: () => true }),
    type: id === parent ? ChannelType.GuildText : ChannelType.PublicThread,
    isThread: () => id === channel,
    isSendable: () => true,
    messages: { fetch: async () => message },
    sendTyping: async () => {},
    send: async (payload: MessageCreateOptions) => {
      sends.push(payload);
      sent.resolve();
      if (next.kind === "lost-ack") AbortSignal.abort().throwIfAborted();
      return { id: "100000000000000007" };
    },
  });
  Object.assign(client.channels, { resolve: room, fetch: async (id: string) => room(id) });
  return {
    sends,
    calls,
    starts,
    async sweep(writer: Writer, url: string, event: string) {
      next.kind = event;
      const gateway = new Discord(
        client,
        {
          DISCORD_BOT_TOKEN: "fixture",
          DISCORD_BOT_CLIENT_ID: bot,
          DISCORD_CHANNEL_IDS: event === "retire" ? [] : [parent],
          REDIS_URL: url,
          EVE_SERVICE_URL: endpoint.url.href,
          AGENT_INGRESS_SECRET: secret,
        },
        writer,
      );
      expect(await gateway.sweep()).toBe(true);
      await (event === "lost-ack" ? sent.promise : writer.checkpoint.promise);
    },
    async [Symbol.asyncDispose]() {
      decision.mockRestore();
      await endpoint.stop(true);
      await client.destroy();
    },
  };
}

async function takeover(box: ReturnType<typeof fixture>, previous: Writer) {
  const raw = (await previous.entries())[0]?.[1];
  if (!raw) return panic("Delivery disappeared before the restart");
  const next = new Writer(box.redis, box.namespace);
  expect(await next.acquire()).toBe(false);
  await box.redis.expire(box.lease, 0);
  expect(await next.acquire()).toBe(true);
  previous.interrupt = undefined;
  expect(await previous.admit(fragment, raw)).toBe(false);
  expect(await previous.replace(source, raw, "stale")).toBe(false);
  expect(await previous.finish(source, raw)).toBe(false);
  await previous.release();
  expect(await next.entries()).toEqual([[source, raw]]);
  expect(await next.admit(source, raw)).toBe(false);
  return next;
}

async function phase(writer: Writer) {
  const entries = await writer.entries();
  const final = await writer.outcome(source);
  if (final) {
    expect(entries).toHaveLength(0);
    expect(await writer.admit(source, "duplicate")).toBe(false);
    return final;
  }
  const job = decode(entries[0]?.[1] ?? "").data;
  if (!job) return panic("Expected a decodable pending delivery");
  expect(job).toMatchObject({ source, owner, parent, channel });
  return job.phase;
}

redisTest("Eve retries keep their source and recovery polls the same waiting turn", async () => {
  await using box = fixture();
  await using discord = transport(false);
  const first = new Writer(box.redis, box.namespace);
  expect(await first.acquire()).toBe(true);
  const ready = {
    ...original,
    phase: "ready",
    objective: "Research",
    thread: channel,
    organizer: false,
  };
  expect(await first.admit(source, JSON.stringify(ready))).toBe(true);
  first.interrupt = "before-replace";
  await discord.sweep(first, box.url, "pending");
  expect(await phase(first)).toBe("ready");
  const second = await takeover(box, first);
  second.interrupt = "replace";
  await discord.sweep(second, box.url, "pending");
  expect(await phase(second)).toBe("running");
  const key = address(ready) + "/" + source;
  expect(discord.starts).toEqual([key, key]);
  const polling = await takeover(box, second);
  polling.interrupt = "replace";
  await discord.sweep(polling, box.url, "waiting");
  const pending = decode((await polling.entries())[0]?.[1] ?? "").data;
  expect(pending).toMatchObject({
    phase: "running",
    session: "s",
    turn: "t",
    progress: { phase: "waiting-for-approval", blocked: true },
  });
  expect(discord.sends).toHaveLength(0);
  const final = await takeover(box, polling);
  await discord.sweep(final, box.url, "answer");
  expect(await phase(final)).toBe("delivered");
  expect(discord.calls).toEqual(["start", "start", "read", "read"]);
  expect(discord.sends).toHaveLength(1);
});

const paths = getSimplePaths(work, { toState: (state) => state.status === "done" });
test("the work graph reaches all three terminal receipts", () => {
  expect(paths).toHaveLength(18);
  expect(new Set(paths.map(({ state }) => state.value))).toEqual(
    new Set(["delivered", "retired", "uncertain"]),
  );
});

for (const { steps, state: terminal } of paths) {
  const trace = steps.slice(1).map(({ event }) => event.type);
  redisTest("Redis handoff at each step of " + trace.join(" "), async () => {
    await using box = fixture();
    await using discord = transport(trace.includes("inline"));
    let writer = new Writer(box.redis, box.namespace);
    expect(await writer.acquire()).toBe(true);
    const calls = [];
    for (const { state, event } of steps) {
      if (state.matches("received")) {
        expect(await writer.admit(source, JSON.stringify(original))).toBe(true);
      } else {
        writer = await takeover(box, writer);
        if (event.type === "timeout") {
          const raw = (await writer.entries())[0]?.[1] ?? "";
          const paint = decode(raw).data;
          expect(paint?.phase).toBe("paint");
          expect(
            await writer.replace(
              source,
              raw,
              JSON.stringify({ ...paint, attempt: Date.now() - 90_000 }),
            ),
          ).toBe(true);
        }
        if (["pending", "answer", "lost"].includes(event.type))
          calls.push(calls.length ? "read" : "start");
        if (state.status !== "done") writer.interrupt = "replace";
        await discord.sweep(writer, box.url, event.type);
      }
      expect(await phase(writer)).toBe(state.value);
      expect(discord.calls).toEqual(calls);
    }
    expect(discord.sends).toHaveLength(Number(terminal.matches("delivered")));
  });
}

for (const crash of ["before-send", "lost-ack", "before-cleanup"]) {
  redisTest("a restart at " + crash + " reuses the original Discord nonce", async () => {
    await using box = fixture();
    await using discord = transport(false);
    const writer = new Writer(box.redis, box.namespace);
    expect(await writer.acquire()).toBe(true);
    const paint = { ...original, phase: "paint", thread: channel, organizer: false, text: "Done" };
    expect(await writer.admit(source, JSON.stringify(paint))).toBe(true);
    if (crash === "before-send") writer.interrupt = "replace";
    if (crash === "before-cleanup") writer.interrupt = "finish";
    await discord.sweep(writer, box.url, crash);
    expect(await phase(writer)).toBe("paint");
    const pending = decode((await writer.entries())[0]?.[1] ?? "").data;
    expect(pending).toMatchObject({ attempt: expect.any(Number) });
    expect(discord.sends).toHaveLength(Number(crash !== "before-send"));
    const successor = await takeover(box, writer);
    await discord.sweep(successor, box.url, "acknowledge");
    expect(await phase(successor)).toBe("delivered");
    expect(discord.sends).toHaveLength(crash === "before-send" ? 1 : 2);
    for (const send of discord.sends)
      expect(send).toMatchObject({ nonce: source, enforceNonce: true, content: paint.text });
    expect(discord.calls).toEqual([]);
  });
}
