/** @fileoverview Real Redis leases, simulated Discord buttons and a loopback Eve channel. */

import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { stagingDenied } from "@wack/discord/staging.ts";
import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import {
  Client,
  type MessageCreateOptions,
  type MessageEditOptions,
  MessageFlags,
} from "discord.js";

import * as transport from "../gateway/effect-provider.ts";
import { Interactions } from "../gateway/interactions.ts";
import { Ledger } from "../gateway/ledger.ts";
import type { Settings } from "../gateway/settings.ts";
import type { Running } from "../gateway/work.ts";
import { guildId } from "../lib/access.ts";
import * as access from "../lib/access.ts";
import * as actions from "../lib/actions.ts";
import { effectPrompt, effectRequest } from "../lib/effects.ts";
import { type Approval, decision, type Decision } from "../lib/wire.ts";

const url = process.env.REDIS_TEST_URL;
const review = test.skipIf(!url);
const bot = "100000000000000001";
const peer = "100000000000000002";
const messageId = "100000000000000003";
const secondId = "100000000000000008";
const subject = {
  source: "100000000000000004",
  owner: "100000000000000005",
  parent: "100000000000000006",
  thread: "100000000000000007",
  organizer: true,
  session: "session",
  turn: "turn",
};
const proposal: Approval = {
  id: "ab".repeat(32),
  text: "Record the workshop decision",
  review: "requester",
  expiresAt: Date.now() + 60_000,
};

function eve() {
  const secret = crypto.randomUUID();
  const calls: Decision[] = [];
  const state = { rejected: false, wait: async () => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("Unauthorized", { status: 403 });
      const raw = await Result.tryPromise(() => request.json());
      const op = decision.safeParse(Result.isOk(raw) ? raw.value : {});
      if (!op.success) return new Response("Bad decision", { status: 400 });
      calls.push(op.data);
      await state.wait();
      if (state.rejected) return Response.json({ kind: "rejected" });
      return Response.json({ kind: "pending", session: subject.session, turn: subject.turn });
    },
  });
  return { server, calls, secret, state };
}

function discord() {
  const client = new Client<true>({ intents: [] });
  const posts: MessageCreateOptions[] = [];
  const cards = new Set<MessageCreateOptions["nonce"]>();
  const edits: { id: string; payload: MessageEditOptions }[] = [];
  const lost = new Set<string>();
  const room = {
    id: subject.thread,
    parentId: subject.parent,
    guildId,
    isSendable: () => true,
    async send(payload: MessageCreateOptions) {
      posts.push(payload);
      cards.add(payload.nonce);
      if (lost.delete("send")) AbortSignal.abort().throwIfAborted();
      return { id: cards.size === 1 ? messageId : secondId };
    },
    messages: {
      async edit(id: string, payload: MessageEditOptions) {
        edits.push({ id, payload });
        if (lost.delete("edit")) AbortSignal.abort().throwIfAborted();
        return { id };
      },
    },
  };
  Object.assign(client, { user: { id: bot } });
  Object.assign(client.channels, { fetch: async (id: string) => id === room.id && room });
  return { client, posts, edits, lost };
}

function click(actor = subject.owner, choice = "approve") {
  const acknowledgements: string[] = [];
  const replies: string[] = [];
  return {
    acknowledgements,
    replies,
    customId: "wack:" + proposal.id + ":" + choice,
    applicationId: bot,
    guildId,
    channelId: subject.thread,
    user: { id: actor, bot: false },
    message: { id: messageId, author: { id: bot } },
    async deferUpdate() {
      acknowledgements.push("update");
    },
    async followUp(options: { flags: MessageFlags.Ephemeral; content: string }) {
      expect(options.flags).toBe(MessageFlags.Ephemeral);
      replies.push(options.content);
    },
  };
}

async function fixture(organizer = true, grant = "memory.review") {
  const target = url && URL.parse(url);
  if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  const redis = new RedisClient(target.href);
  const namespace = crypto.randomUUID();
  const service = eve();
  const room = discord();
  const denied = new Set<string>();
  const settings: Settings = {
    DISCORD_BOT_TOKEN: "test",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: [subject.parent],
    REDIS_URL: target.href,
    EVE_SERVICE_URL: service.server.url.href,
    AGENT_INGRESS_SECRET: service.secret,
  };
  const job: Running = {
    ...subject,
    phase: "running",
    channel: subject.thread,
    organizer,
    at: Date.now(),
    progress: { blocked: true, revision: 1, updatedAt: Date.now(), changes: 0, milestones: [] },
  };
  let ledger = new Ledger(redis, namespace);
  expect(await ledger.acquire()).toBe(true);
  expect(await ledger.admit(job.source, JSON.stringify(job))).toBe(true);
  function worker() {
    return new Interactions(
      room.client,
      settings,
      ledger,
      async (auth, capability) => !!auth && !denied.has(auth.principalId) && capability === grant,
    );
  }
  return {
    ...room,
    calls: service.calls,
    state: service.state,
    denied,
    settings,
    job,
    ledger,
    worker,
    async restart() {
      await ledger.release();
      ledger = new Ledger(redis, namespace);
      expect(await ledger.acquire()).toBe(true);
      return worker();
    },
    async [Symbol.asyncDispose]() {
      await service.server.stop(true);
      await room.client.destroy();
      await ledger.release();
      const keys = await redis.keys("{" + namespace + "}:*");
      if (keys.length) await redis.del(...keys);
      redis.close();
    },
  };
}

review("Devver denies unlisted reviewers before sending an approval to Eve", async () => {
  await using box = await fixture();
  box.settings.VERCEL_TARGET_ENV = "staging";
  box.settings.STAGING_WHITELIST = [subject.owner];
  const worker = box.worker();
  await worker.sync(box.job, { ...proposal, review: "second-party" }, 1);
  expect(box.posts).toHaveLength(1);
  const button = click(peer);
  await worker.receive(button);
  expect(button.replies).toEqual([stagingDenied]);
  expect(box.calls).toHaveLength(0);
  expect(box.edits).toHaveLength(0);
});

review("a replacement gateway reuses the card and fences the old button handler", async () => {
  await using box = await fixture();
  const previous = box.worker();
  await Promise.all([previous.sync(box.job, proposal, 1), previous.sync(box.job, proposal, 1)]);
  expect(box.posts).toHaveLength(1);
  const next = await box.restart();
  await previous.receive(click());
  await previous.sync(box.job, undefined, 2);
  expect(box.calls).toHaveLength(0);
  expect(box.edits).toHaveLength(0);
  await next.sync(box.job, proposal, 1);
  expect(box.posts).toHaveLength(1);
  await next.receive(click());
  await next.sync(box.job, undefined, 2);
  await next.receive(click(subject.owner, "deny"));
  expect(box.calls).toEqual([
    { ...subject, action: "respond", actor: subject.owner, id: proposal.id, decision: "approve" },
  ]);
  expect(box.edits).toMatchObject([
    {
      id: messageId,
      payload: {
        components: [
          {
            accent_color: 0x248046,
            components: [{ content: proposal.text + " · Approved by <@" + subject.owner + ">" }],
          },
        ],
      },
    },
  ]);
});

review("a forged, cross-thread or unauthorized click cannot settle the request", async () => {
  await using box = await fixture();
  const worker = box.worker();
  await worker.sync(box.job, proposal, 1);
  const valid = click();
  for (const change of [
    click(peer),
    click(peer, "deny"),
    click(subject.owner, "yes"),
    { user: { id: subject.owner, bot: true } },
    { customId: "wack:" + "ef".repeat(32) + ":approve" },
    { message: { ...valid.message, id: peer } },
    { message: { ...valid.message, author: { id: peer } } },
    { guildId: peer },
    { applicationId: peer },
    { channelId: peer },
  ])
    await worker.receive({ ...valid, ...change });
  box.denied.add(subject.owner);
  await worker.receive(valid);
  expect(box.calls).toHaveLength(0);
  box.denied.clear();
  await worker.receive(click(subject.owner, "deny"));
  expect(JSON.stringify(box.edits)).toContain("Cancelled by <@" + subject.owner + ">");
  expect(box.calls).toEqual([
    { ...subject, action: "respond", actor: subject.owner, id: proposal.id, decision: "deny" },
  ]);
});

review("only a failed click needs a private response", async () => {
  await using box = await fixture();
  const worker = box.worker();
  await worker.sync(box.job, proposal, 1);
  const rejected = click();
  box.state.rejected = true;
  await worker.receive(rejected);
  expect(rejected.acknowledgements).toEqual(["update"]);
  expect(rejected.replies).toHaveLength(1);
  expect(box.edits).toHaveLength(0);
  box.state.rejected = false;
  const accepted = click();
  await worker.receive(accepted);
  expect(accepted.acknowledgements).toEqual(["update"]);
  expect(accepted.replies).toHaveLength(0);
  expect(box.edits).toHaveLength(1);
  expect(box.calls).toHaveLength(2);
});

review("a second-party decision requires two currently authorized organizers", async () => {
  await using box = await fixture();
  const worker = box.worker();
  await worker.sync(box.job, { ...proposal, review: "second-party" }, 1);
  await worker.receive(click());
  for (const id of [subject.owner, peer]) {
    box.denied.add(id);
    await worker.receive(click(peer));
    box.denied.delete(id);
  }
  expect(box.calls).toHaveLength(0);
  box.lost.add("edit");
  await worker.receive(click(peer));
  const successor = await box.restart();
  await successor.sync(box.job, undefined, 2);
  expect(box.edits).toHaveLength(2);
  expect(box.edits[1]).toEqual(box.edits[0]);
  expect(JSON.stringify(box.edits[1])).toContain("Approved by <@" + peer + ">");
  expect(box.calls).toEqual([
    { ...subject, action: "respond", actor: peer, id: proposal.id, decision: "approve" },
  ]);
});

review("out-of-scope, expired and public reviews cannot post a card", async () => {
  {
    await using box = await fixture();
    Object.assign(box.settings, { DISCORD_CHANNEL_IDS: [] });
    await box.worker().sync(box.job, proposal, 1);
    expect(box.posts).toHaveLength(0);
  }
  await using member = await fixture(false);
  await member.worker().sync(member.job, proposal, 1);
  expect(member.posts).toHaveLength(0);
  await using expired = await fixture();
  await expired.worker().sync(expired.job, { ...proposal, expiresAt: Date.now() - 1 }, 1);
  expect(expired.posts).toHaveLength(0);
});

review("an old approval cannot target a replacement turn or a finished job", async () => {
  await using box = await fixture();
  const worker = box.worker();
  await worker.sync(box.job, proposal, 1);
  const replacement = JSON.stringify({ ...box.job, turn: "replacement" });
  expect(await box.ledger.replace(box.job.source, JSON.stringify(box.job), replacement)).toBe(true);
  await worker.receive(click());
  expect(await box.ledger.finish(box.job.source, replacement)).toBe(true);
  await worker.receive(click());
  expect(box.calls).toHaveLength(0);
});

review("a delayed poll cannot replace or withdraw the current review", async () => {
  await using box = await fixture();
  const worker = box.worker();
  await worker.sync(box.job, proposal, 3);
  await worker.sync(box.job, { ...proposal, id: "cd".repeat(32) }, 2);
  await worker.sync(box.job, undefined, 2);
  expect(box.posts).toHaveLength(1);
  expect(box.edits).toHaveLength(0);
  await worker.receive(click());
  expect(box.calls).toHaveLength(1);
});

review(
  "a replacement approval has its own card and rejects clicks from the prior card",
  async () => {
    await using box = await fixture();
    const worker = box.worker();
    const replacement = { ...proposal, id: "cd".repeat(32), text: "An amended decision" };
    await worker.sync(box.job, proposal, 1);
    await worker.sync(box.job, replacement, 2);
    await worker.sync(box.job, replacement, 2);
    expect(box.posts).toHaveLength(2);
    expect(box.posts[0]?.nonce).not.toBe(box.posts[1]?.nonce);
    expect(box.edits).toMatchObject([
      {
        id: messageId,
        payload: { components: [{ components: [{ content: proposal.text + " · Withdrawn" }] }] },
      },
    ]);
    const current = { ...click(), customId: "wack:" + replacement.id + ":approve" };
    await worker.receive(click());
    await worker.receive(current);
    expect(box.calls).toHaveLength(0);
    await worker.receive({ ...current, message: { ...current.message, id: secondId } });
    expect(box.calls).toMatchObject([{ id: replacement.id, decision: "approve" }]);
  },
);

review("access and lease changes during authorization fence both sends and decisions", async () => {
  for (const stage of ["send", "decision"]) {
    await using box = await fixture();
    const worker = box.worker();
    box.denied.add(subject.owner);
    await worker.sync(box.job, proposal, 1);
    expect(box.posts).toHaveLength(0);
    box.denied.clear();
    const former = new Interactions(box.client, box.settings, box.ledger, async () => {
      await box.ledger.release();
      return true;
    });
    if (stage === "send") {
      await former.sync(box.job, proposal, 1);
      expect(box.posts).toHaveLength(0);
    } else {
      await worker.sync(box.job, proposal, 1);
      expect(box.posts).toHaveLength(1);
      await former.receive(click());
      expect(box.calls).toHaveLength(0);
    }
  }
});

review("a retry reuses the nonce and a cancelled review stays closed after recovery", async () => {
  await using box = await fixture();
  const worker = box.worker();
  box.lost.add("send");
  await worker.sync(box.job, proposal, 1);
  await worker.receive(click());
  expect(box.calls).toHaveLength(0);
  const successor = await box.restart();
  await successor.sync(box.job, proposal, 1);
  expect(box.posts).toHaveLength(2);
  expect(box.posts[0]?.nonce).toBeTruthy();
  expect(box.posts[1]?.nonce).toBe(box.posts[0]?.nonce);
  box.lost.add("edit");
  await successor.sync(box.job, undefined, 3);
  await successor.receive(click());
  const resumed = await box.restart();
  await resumed.sync(box.job, undefined, 3);
  await resumed.sync(box.job, proposal, 1);
  await resumed.receive(click());
  expect(box.edits).toHaveLength(2);
  expect(box.edits[1]).toEqual(box.edits[0]);
  expect(box.posts).toHaveLength(2);
  expect(box.calls).toHaveLength(0);
});

review(
  "a retry claimed at 89 seconds cannot dispatch after two seconds of authorization",
  async () => {
    await using box = await fixture();
    const start = Date.now();
    const request = { ...proposal, expiresAt: start + 600_000 };
    let now = start;
    const checks: number[] = [];
    const worker = new Interactions(
      box.client,
      box.settings,
      box.ledger,
      async () => {
        checks.push(now - start);
        if (checks.length === 2) now += 2000;
        return true;
      },
      () => now,
    );
    box.lost.add("send");
    await worker.sync(box.job, request, 1);
    expect(box.posts).toHaveLength(1);
    now += 89_000;
    await worker.sync(box.job, request, 1);
    expect(now - start).toBe(91_000);
    expect(checks).toEqual([0, 89_000]);
    expect(box.posts).toHaveLength(1);
    expect(await box.ledger.read("review:" + subject.source)).toContain('"phase":"uncertain"');
    await worker.sync(box.job, request, 1);
    await worker.receive(click());
    expect(box.posts).toHaveLength(1);
    expect(box.calls).toHaveLength(0);
  },
);

review("a member does not acquire review access through channel configuration", async () => {
  await using box = await fixture(false);
  await box.worker().sync(box.job, proposal, 1);
  expect(box.posts).toHaveLength(0);
});

review("only a live blocked turn backs off, and a decision wakes it immediately", async () => {
  await using box = await fixture();
  const worker = box.worker();
  const blocked = {
    ...box.job,
    progress: { revision: 1, updatedAt: Date.now(), changes: 0, blocked: true, milestones: [] },
  };
  expect(worker.waiting(blocked)).toBe(false);
  await worker.sync(box.job, proposal, 1);
  expect(worker.waiting(blocked)).toBe(true);
  expect(worker.waiting({ ...blocked, progress: { ...blocked.progress, blocked: false } })).toBe(
    false,
  );
  expect(box.worker().waiting(blocked)).toBe(false);
  await worker.receive(click());
  expect(worker.waiting(blocked)).toBe(false);
});

review("a late poll cannot publish a card for a turn that has retired", async () => {
  await using box = await fixture();
  const worker = box.worker();
  expect(await box.ledger.finish(box.job.source, JSON.stringify(box.job))).toBe(true);
  await worker.sync(box.job, proposal, 1);
  expect(box.posts).toHaveLength(0);
});

for (const rejected of [false, true])
  review(
    "a pending button response pauses its source until Eve " + (rejected ? "rejects" : "accepts"),
    async () => {
      await using box = await fixture();
      let now = Date.now();
      const worker = new Interactions(
        box.client,
        box.settings,
        box.ledger,
        async () => true,
        () => now,
      );
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      using _resume = { [Symbol.dispose]: () => release.resolve() };
      box.state.rejected = rejected;
      box.state.wait = () => {
        started.resolve();
        return release.promise;
      };
      await worker.sync(box.job, { ...proposal, expiresAt: now + 60_000 }, 1);
      const pending = worker.receive(click());
      await started.promise;
      now += 16_000;
      expect(worker.waiting(box.job)).toBe(true);
      expect(worker.waiting({ ...box.job, source: peer })).toBe(false);
      expect(box.worker().waiting(box.job)).toBe(false);
      await worker.receive(click(subject.owner, "deny"));
      expect(box.calls).toHaveLength(1);
      expect(worker.waiting(box.job)).toBe(true);
      release.resolve();
      await pending;
      expect(worker.waiting(box.job)).toBe(false);
      expect(box.edits).toHaveLength(Number(!rejected));
    },
  );

async function operations(cleanup: DisposableStack) {
  const db = createClient({ url: "file::memory:" });
  cleanup.defer(() => db.close());
  for (const migration of ["0004_operations.sql", "0008_effects.sql"])
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../../../migrations", migration)).text(),
    );
  const clock = { now: Date.now() };
  const store = new actions.ActionStore(db, () => clock.now);
  const repository = spyOn(actions, "actionStore").mockReturnValue(store);
  cleanup.defer(() => repository.mockRestore());
  return { db, clock, store };
}

review("a replacement gateway can recover the reviewer from the durable decision", async () => {
  await using box = await fixture(true, "organization.write");
  using cleanup = new DisposableStack();
  const { clock, store } = await operations(cleanup);
  const payload = { kind: "announce", content: "See you at Hack Night." } as const;
  const request = effectRequest(subject, payload, {
    sessionId: subject.session,
    turnId: subject.turn,
    callId: "call",
    interactionId: "button",
    expiresAt: clock.now + 60_000,
  });
  const allowed = async (actor: string) => actor === subject.owner;
  await store.propose(request, allowed);
  const text = effectPrompt(subject.parent, payload);
  await box
    .worker()
    .sync(
      box.job,
      { ...proposal, id: actions.actionId(request), text, capability: "organization.write" },
      1,
    );
  await store.decide(request, subject.owner, false, allowed);
  const replacement = await box.restart();
  await replacement.sync(box.job, undefined, 2);
  expect(JSON.stringify(box.edits)).toContain(
    "Post in <#" + subject.parent + "> without mentions · Cancelled by <@" + subject.owner + ">",
  );
  expect(box.calls).toHaveLength(0);
});

for (const interruption of ["lost provider reply", "lost SQL receipt"])
  review(
    "an approved announcement survives a writer handoff and reconciles a " + interruption,
    async () => {
      await using box = await fixture(true, "organization.write");
      using cleanup = new DisposableStack();
      box.settings.WACK_CHANNEL_POLICY = {
        [subject.parent]: {
          environment: "organizer",
          memory: "ephemeral",
          initiative: "off",
          cooldownSeconds: 0,
          dailyBudget: 0,
        },
      };
      const { db, clock, store } = await operations(cleanup);
      const payload = { kind: "announce", content: "Bring prototyping supplies." } as const;
      const request = effectRequest(subject, payload, {
        sessionId: subject.session,
        turnId: subject.turn,
        callId: "call",
        interactionId: "button",
        expiresAt: clock.now + 90_000,
      });
      const id = actions.actionId(request);
      const authorized = async (actor: string) => actor === subject.owner;
      const policy = spyOn(access, "recheckCapability").mockImplementation(
        async (auth, name) =>
          !!auth && name === "organization.write" && authorized(auth.principalId),
      );
      cleanup.defer(() => policy.mockRestore());
      const sends: string[] = [];
      const provider = spyOn(transport, "perform").mockImplementation(
        async (_, parent, input, key, renew) => {
          if (await renew()) sends.push(JSON.stringify({ parent, input, key }));
          return { status: "unknown" };
        },
      );
      cleanup.defer(() => provider.mockRestore());
      const receipt = {
        status: "confirmed",
        providerReceipt: "discord:message:" + secondId,
      } as const;
      const inspect = spyOn(transport, "reconcile").mockResolvedValue(receipt);
      cleanup.defer(() => inspect.mockRestore());
      const card: Approval = {
        id,
        text: effectPrompt(subject.parent, payload),
        capability: "organization.write",
        review: "requester",
        expiresAt: request.expiresAt,
      };
      const approved = { ...card, dispatch: payload };
      expect(await store.propose(request, authorized)).toMatchObject({
        value: { status: "pending" },
      });
      const first = box.worker();
      expect(await first.sync(box.job, card, 1)).toBe(true);
      expect(box.posts).toHaveLength(1);
      const button = { ...click(), customId: "wack:" + id + ":approve" };
      await first.receive(button);
      expect(box.calls).toMatchObject([{ id, actor: subject.owner, decision: "approve" }]);
      expect(await store.decide(request, subject.owner, true, authorized)).toMatchObject({
        value: { status: "authorized" },
      });
      if (interruption === "lost SQL receipt") {
        await db.execute(`CREATE TRIGGER interrupt BEFORE UPDATE OF provider_receipt ON action_records
        BEGIN SELECT RAISE(ABORT, 'offline'); END`);
        expect(await first.sync(box.job, approved, 2)).toBe(false);
        expect(sends).toHaveLength(1);
        await db.execute("DROP TRIGGER interrupt");
        expect(await store.quarantineDiscord(id)).toMatchObject({ value: { status: "executing" } });
        clock.now += actions.staleDiscordClaimMs;
      }
      const worker = await box.restart();
      await first.sync(box.job, approved, 2);
      const changed = { ...payload, content: "Different announcement" };
      expect(
        await worker.sync(
          box.job,
          { ...approved, text: effectPrompt(subject.parent, changed), dispatch: changed },
          2,
        ),
      ).toBe(false);
      expect(sends).toHaveLength(Number(interruption === "lost SQL receipt"));
      expect(await worker.sync(box.job, approved, 2)).toBe(true);
      expect(await worker.sync(box.job, approved, 2)).toBe(true);
      await worker.receive(button);
      expect(box.calls).toHaveLength(1);
      expect(sends).toEqual([JSON.stringify({ parent: subject.parent, input: payload, key: id })]);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(await store.read(id)).toMatchObject({ value: receipt });
      expect(box.edits).toHaveLength(1);
      expect(box.posts).toHaveLength(1);
    },
  );
