/** @fileoverview Exercise SQL and the real gateway writer together. Only discord.js's transport is local. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { Client, Events, Message, PermissionFlagsBits, Routes, SnowflakeUtil } from "discord.js";

import { actionId, ActionStore } from "../agent/lib/actions.ts";
import {
  announcementNonce,
  bindAnnouncementReader,
  watchAnnouncements,
} from "../gateway/announcement-receipts.ts";
import { perform, reconcile } from "../gateway/effect-provider.ts";
import { executeEffect } from "../gateway/effects.ts";
import { Ledger } from "../gateway/ledger.ts";
import { guildId, organizerRole } from "../shared/access.ts";
import { effectPrompt, effectRequest } from "../shared/effects.ts";
import { channelPolicy } from "../shared/policy.ts";
import { bot, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const { parent, owner } = pilot;
const announcement = { kind: "announce", content: "Rehearsal only." } as const;
const job = {
  ...pilot,
  channel: parent,
  source: "100000000000000005",
  phase: "running",
  at: 0,
  session: "session",
  turn: "turn",
} as const;

function transport() {
  const botRole = "100000000000000006";
  const roles = [
    { id: guildId, position: 0, permissions: "0", name: "everyone", managed: false },
    {
      id: botRole,
      position: 1,
      permissions: String(
        PermissionFlagsBits.ReadMessageHistory | PermissionFlagsBits.SendMessages,
      ),
      name: "writer",
      managed: true,
    },
  ];
  const author = { id: bot, bot: true, username: "Devver" };
  const history: unknown[] = [];
  const writes: unknown[] = [];
  const reads = new Map<string, unknown>([
    [Routes.user(bot), author],
    [Routes.guild(guildId), { id: guildId, roles, features: [], owner_id: owner }],
    [Routes.guildRoles(guildId), roles],
    [Routes.guildMember(guildId, bot), { user: author, roles: [botRole] }],
    [
      Routes.channel(parent),
      {
        id: parent,
        guild_id: guildId,
        type: 0,
        permission_overwrites: [
          { id: guildId, type: 0, deny: "1024", allow: "0" },
          { id: organizerRole, type: 0, deny: "0", allow: "1024" },
          { id: bot, type: 1, deny: "0", allow: "1024" },
        ],
      },
    ],
    [Routes.channelMessages(parent), history],
  ]);
  const client = new Client<true>({
    intents: [],
    rest: {
      async makeRequest(url, options) {
        const endpoint = URL.parse(url)?.pathname.replace("/api/v10", "") ?? "";
        if (options.method === "GET")
          return reads.has(endpoint)
            ? Response.json(reads.get(endpoint))
            : new Response("Missing", { status: 404 });
        writes.push({ method: options.method, endpoint, body: options.body });
        // A gateway timeout can hide a successfully created message.
        return new Response("No acknowledgement", { status: 504 });
      },
    },
  });
  client.rest.setToken("fixture");
  return {
    client,
    author,
    history,
    writes,
    reads,
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

async function connect(client: Client<true>) {
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [parent]: { ...channelPolicy(parent), capabilities: ["organization.write"] },
  });
  const ready = await Result.tryPromise(async () => {
    Object.assign(client, { user: await client.users.fetch(bot), token: "fixture" });
    await client.guilds.fetch(guildId);
  });
  expect(Result.isOk(ready)).toBe(true);
}

test("a lost acknowledgement and missing nonce quarantine the first call across workers", async () => {
  const db = createClient({ url: "file::memory:" });
  using cleanup = new DisposableStack();
  cleanup.defer(() => db.close());
  for (const name of ["0004_operations", "0008_effects"])
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations", name + ".sql")).text(),
    );
  await using room = transport();
  const { client, author, history, writes } = room;
  await connect(client);
  const store = new ActionStore(db);
  const current = async (actor: string) => actor === owner;
  const live = async () => true;
  async function prepare(callId: string) {
    const input = effectRequest(job, announcement, {
      sessionId: job.session,
      turnId: job.turn,
      callId,
      interactionId: "review-" + callId,
      expiresAt: Date.now() + 60_000,
    });
    expect(await store.propose(input, current)).toMatchObject({ value: { status: "pending" } });
    expect(await store.decide(input, owner, true, current)).toMatchObject({
      value: { status: "authorized" },
    });
    return {
      id: actionId(input),
      capability: "organization.write",
      review: "requester",
      text: effectPrompt(parent, announcement),
      dispatch: announcement,
      expiresAt: input.expiresAt,
    } as const;
  }
  const first = await prepare("original");
  const attempt = (card: typeof first) =>
    executeEffect(client, job, card, live, {
      store: new ActionStore(db),
      check: async (auth, capability) =>
        auth?.principalId === owner && capability === "organization.write",
      send: perform,
      inspect: reconcile,
    });
  const message = {
    id: "100000000000000008",
    author,
    channel_id: parent,
    content: announcement.content,
  };
  await attempt(first);
  const nonce = "e" + first.id.slice(0, 24);
  expect(writes).toEqual([
    {
      method: "POST",
      endpoint: Routes.channelMessages(parent),
      body: expect.stringContaining(JSON.stringify(nonce)),
    },
  ]);
  expect(await store.read(first.id)).toMatchObject({ value: { status: "unknown" } });
  history.push(message);
  await attempt(first);
  expect(await store.read(first.id)).toMatchObject({ value: { status: "unknown" } });
  const duplicate = await prepare("fresh-call");
  await attempt(duplicate);
  expect(await store.read(duplicate.id)).toMatchObject({ value: { status: "invalidated" } });
  history.splice(0, 1, { ...message, nonce, edited_timestamp: "2026-12-29T00:00:00Z" });
  await attempt(first);
  expect(await store.read(first.id)).toMatchObject({ value: { status: "unknown" } });
  history.splice(0, 1, { ...message, nonce });
  await attempt(first);
  await attempt(first);
  expect(await store.read(first.id)).toMatchObject({
    value: { status: "confirmed", providerReceipt: "discord:message:" + message.id },
  });
  expect(writes).toHaveLength(1);
});

const url = process.env.REDIS_TEST_URL;
const key = "cf".repeat(32);
const nonce = announcementNonce(key);
const slot = "announcement:" + nonce;
const live = async () => true;

function ledgerFixture() {
  const target = URL.parse(url ?? "");
  if (target?.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  const redis = new RedisClient(target.href);
  const namespace = crypto.randomUUID();
  return {
    lease: new Ledger(redis, namespace),
    successor: new Ledger(redis, namespace),
    async [Symbol.asyncDispose]() {
      const entries = await redis.keys("{" + namespace + "}:*");
      if (entries.length) await redis.del(...entries);
      redis.close();
    },
  };
}

function observer(box: ReturnType<typeof transport>, ledger: Ledger) {
  const pending: Promise<void>[] = [];
  const { client, author } = box;
  watchAnnouncements(client, ledger, {
    track(work) {
      const task = work();
      pending.push(task);
      return task;
    },
  });
  const post = {
    id: SnowflakeUtil.generate().toString(),
    author,
    guild_id: guildId,
    channel_id: parent,
    content: announcement.content,
    type: 0,
  };
  async function emit(
    fields: Partial<{
      id: string;
      author: typeof author;
      content: string;
      webhook_id: string;
      edited_timestamp: string;
      channel_id: string;
      guild_id: string;
      nonce: string;
    }>,
  ) {
    const message = Reflect.construct(Message, [client, { ...post, nonce, ...fields }]);
    client.emit(Events.MessageCreate, message);
    await Promise.all(pending.splice(0));
  }
  return { post, emit };
}

test.skipIf(!url)(
  "only the matching nonce-bearing gateway event can bridge a missing REST nonce after a lease handoff",
  async () => {
    await using state = ledgerFixture();
    await using first = transport();
    await connect(first.client);
    expect(await state.lease.acquire()).toBe(true);
    const { post, emit } = observer(first, state.lease);
    await emit({});
    expect(await state.lease.read(slot)).toBeUndefined();
    expect(await perform(first.client, parent, announcement, key, live)).toEqual({
      status: "unknown",
    });
    const reservation = await state.lease.read(slot);
    expect(reservation).toContain('"state":"reserved"');
    for (const fields of [
      { id: "100000000000000008" },
      { author: { ...first.author, id: owner } },
      { webhook_id: owner },
      { edited_timestamp: new Date().toISOString() },
      { content: "different" },
      { channel_id: pilot.thread },
      { guild_id: parent },
      { nonce: "e" + "a".repeat(24) },
    ]) {
      await emit(fields);
      expect(await state.lease.read(slot)).toBe(reservation);
    }
    await emit({});
    const observed = await state.lease.read(slot);
    expect(observed).toContain(post.id);
    expect(observed).not.toContain(post.content);
    await emit({ id: SnowflakeUtil.generate().toString() });
    expect(await state.lease.read(slot)).toBe(observed);
    await state.lease.release();
    expect(await state.successor.acquire()).toBe(true);
    await using replacement = transport();
    await connect(replacement.client);
    bindAnnouncementReader(replacement.client, state.successor);
    const recover = () => reconcile(replacement.client, parent, announcement, key, live);
    const endpoint = Routes.channelMessage(parent, post.id);
    expect(await recover()).toEqual({ status: "unknown" });
    for (const fields of [
      { id: owner },
      { author: { ...post.author, id: owner } },
      { nonce: "e" + "a".repeat(24) },
      { edited_timestamp: new Date().toISOString() },
      { content: "different" },
      { channel_id: pilot.thread },
      { guild_id: parent },
      { webhook_id: owner },
    ]) {
      replacement.reads.set(endpoint, { ...post, ...fields });
      expect(await recover()).toEqual({ status: "unknown" });
    }
    replacement.reads.set(endpoint, post);
    expect(
      await reconcile(
        replacement.client,
        parent,
        announcement,
        key.slice(0, 24) + "d".repeat(40),
        live,
      ),
    ).toEqual({ status: "unknown" });
    expect(
      await reconcile(replacement.client, parent, announcement, key, async () => false),
    ).toEqual({ status: "unknown" });
    expect(await recover()).toEqual({
      status: "confirmed",
      providerReceipt: "discord:message:" + post.id,
    });
    expect(await perform(replacement.client, parent, announcement, key, live)).toEqual({
      status: "failed",
    });
    expect(first.writes).toHaveLength(1);
    expect(replacement.writes).toBeEmpty();
  },
);

test.skipIf(!url)("a fenced gateway cannot persist a delayed announcement event", async () => {
  await using state = ledgerFixture();
  await using first = transport();
  await connect(first.client);
  expect(await state.lease.acquire()).toBe(true);
  const { emit } = observer(first, state.lease);
  expect(await perform(first.client, parent, announcement, key, live)).toEqual({
    status: "unknown",
  });
  await state.lease.release();
  expect(await state.successor.acquire()).toBe(true);
  await emit({});
  expect(await state.successor.read(slot)).toContain('"state":"reserved"');
});
