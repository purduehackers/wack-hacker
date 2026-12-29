/** @fileoverview Rehearse the gateway's initiative against a local SQL store and a fenced Redis writer. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { MockLanguageModelV4 } from "ai/test";
import { panic } from "better-result";
import { RedisClient } from "bun";
import {
  ChannelType,
  Client,
  Collection,
  GuildScheduledEventEntityType,
  GuildScheduledEventStatus,
  Message,
  type MessageCreateOptions,
} from "discord.js";

import { budget, Initiative } from "../gateway/initiative.ts";
import { Intake } from "../gateway/intake.ts";
import { Ledger } from "../gateway/ledger.ts";
import { Relationships } from "../gateway/relationships.ts";
import type { Settings } from "../gateway/settings.ts";
import { guildId } from "../shared/access.ts";
import type { ChannelPolicy } from "../shared/policy.ts";
import { RoutineStore } from "../shared/routine-store.ts";
import { deferHelp, plans, scheduled } from "../shared/routines.ts";

const migration = await Bun.file(join(import.meta.dir, "../migrations/0005_routines.sql")).text();
const bot = "111111111111111111";
const destinationId = "222222222222222222";
const speakerId = "333333333333333333";
const receipt = "444444444444444444";
const start = Date.parse("2027-01-11T23:00:00Z");
const sourceId = "1592317181952000000";
const question = "Why does my TypeScript build fail on GitHub?";
const answer = "Check whether your runner uses the same TypeScript version as your laptop.";
const definition = {
  revision: 1,
  routines: ["unanswered-help", "hack-night-reminder", "project-checkin"],
};
const url = process.env.REDIS_TEST_URL;
const redisTest = test.skipIf(!url);

function response() {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            intent: "question",
            tone: "serious",
            response: "reply",
            text: answer,
          }),
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  });
}

function discord() {
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: bot } });
  const writes: MessageCreateOptions[] = [];
  const state = {
    available: true,
    acknowledged: true,
    reads: 0,
    refreshes: 0,
    onRead: (count: number) => {
      expect(count).toBeGreaterThan(0);
    },
    onRefresh: (count: number) => {
      expect(count).toBeGreaterThan(0);
    },
  };
  const recent = new Collection<string, Message>();
  const events = new Collection<
    string,
    {
      id: string;
      guildId: string;
      name: string;
      entityType: GuildScheduledEventEntityType;
      scheduledStartTimestamp: number;
      status: GuildScheduledEventStatus;
    }
  >();
  const room = {
    id: destinationId,
    type: ChannelType.GuildText,
    isThread: () => false,
    guildId,
    guild: {
      roles: { everyone: { id: guildId }, fetch: async () => [] },
      members: {
        fetch: async ({ user }: { user: string }) => ({ id: user }),
        resolve: () => undefined,
      },
      scheduledEvents: { fetch: async () => events },
    },
    permissionsFor: () => ({ has: () => state.available }),
    messages: {
      fetch: async () => {
        state.reads++;
        state.onRead(state.reads);
        return recent;
      },
    },
    send: async (payload: MessageCreateOptions) => {
      writes.push(payload);
      if (!state.acknowledged) return panic("Simulated loss of Discord acknowledgement");
      return { id: receipt, channelId: destinationId };
    },
  };
  Object.assign(client.channels, {
    resolve: () => room,
    fetch: async () => {
      state.refreshes++;
      state.onRefresh(state.refreshes);
      return room;
    },
  });
  function message(content: string, user = speakerId, id = sourceId) {
    const item = Reflect.construct(Message, [
      client,
      {
        id,
        guild_id: guildId,
        channel_id: destinationId,
        content,
        mentions: [],
        author: { id: user, username: "member", bot: user === bot },
      },
    ]);
    if (!(item instanceof Message)) return panic("Invalid Discord fixture");
    return item;
  }
  const original = message(question);
  recent.set(original.id, original);
  return { client, recent, events, state, writes, original, message };
}

async function fixture(cleanup: AsyncDisposableStack) {
  const target = url && URL.parse(url);
  if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Set REDIS_TEST_URL to a disposable loopback instance");
  const namespace = crypto.randomUUID();
  const redis = cleanup.adopt(new RedisClient(target.href), (value) => value.close());
  const ledger = new Ledger(redis, namespace);
  expect(await ledger.acquire()).toBe(true);
  cleanup.defer(async () => {
    await ledger.release();
    await redis.del("{" + namespace + "}:pending:done:state:initiative:" + destinationId);
  });
  const db = cleanup.adopt(createClient({ url: "file::memory:" }), (value) => value.close());
  await db.executeMultiple(migration);
  const store = new RoutineStore(db, bot);
  const policy: ChannelPolicy = {
    environment: "help",
    initiative: "assist",
    memory: "ephemeral",
    dailyBudget: 2,
    cooldownSeconds: 300,
    capabilities: ["public.read", "public.create"],
  };
  const settings: Settings = {
    DISCORD_BOT_TOKEN: "test",
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_CHANNEL_IDS: [destinationId],
    ORGANIZER_CHANNEL_IDS: [],
    AGENT_URL: "http://127.0.0.1",
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
    REDIS_URL: target.href,
  };
  const config = plans(JSON.stringify({ [destinationId]: definition }));
  const clock = { now: start };
  const box = discord();
  cleanup.defer(() => box.client.destroy());
  const model = response();
  const restart = () =>
    new Initiative(box.client, settings, ledger, {
      plans: () => config,
      policy: () => policy,
      store,
      model,
      now: () => clock.now,
    });
  const [job] = deferHelp(
    { destinationId, sourceId, speakerId, at: start },
    config[destinationId],
    policy,
  );
  if (!job) return panic("Invalid help fixture");
  return { ...box, policy, config, clock, settings, ledger, store, model, restart, job };
}

redisTest("a restart during the quiet period preserves one tool-free reply", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  const worker = box.restart();
  const intake = new Intake(box.settings, new Relationships(box.ledger));
  const offerHelp = (message: Message) => worker.observe(message);
  expect(await intake.receive(box.original, offerHelp)).toBe("ignore");
  expect(await intake.receive(box.original, offerHelp)).toBe("ignore");
  box.clock.now = start + 89_999;
  await worker.sweep();
  expect(box.model.doGenerateCalls).toHaveLength(0);
  box.clock.now++;
  await Promise.all([box.restart().sweep(), box.restart().sweep()]);
  await box.restart().sweep();
  expect(box.writes).toEqual([
    {
      content: answer,
      allowedMentions: { parse: [], repliedUser: false },
      nonce: sourceId,
      enforceNonce: true,
      reply: { messageReference: sourceId, failIfNotExists: true },
    },
  ]);
  expect(box.model.doGenerateCalls).toHaveLength(1);
  expect(box.model.doGenerateCalls[0]?.tools ?? []).toHaveLength(0);
  expect(JSON.stringify(box.model.doGenerateCalls[0]?.prompt)).not.toContain(speakerId);
  expect(await box.store.read(box.job.occurrenceId)).toMatchObject({
    phase: "completed",
    reason: receipt,
  });
});

redisTest("a human answer while preparing assistance cancels the unsent reply", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  await box.restart().observe(box.original);
  box.state.onRead = (count) => {
    if (count === 2) {
      box.recent.clear();
      box.recent.set(receipt, box.message("I fixed this last week.", receipt, receipt));
    }
  };
  box.clock.now += 90_000;
  await box.restart().sweep();
  expect(box.model.doGenerateCalls).toHaveLength(1);
  expect(box.writes).toEqual([]);
  expect((await box.store.read(box.job.occurrenceId))?.reason).toBe("evidence changed");
});

for (const scenario of [
  "deleted",
  "revoked",
  "changed",
  "shadow",
  "opt-out",
  "disabled",
  "organizer",
] as const)
  redisTest("proactive help fails closed when " + scenario, async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await fixture(cleanup);
    await box.restart().observe(box.original);
    if (scenario === "deleted") box.recent.clear();
    if (scenario === "shadow") box.settings.WACK_CONVERSATION = { [destinationId]: "shadow" };
    if (scenario === "organizer") box.settings.ORGANIZER_CHANNEL_IDS.push(destinationId);
    if (scenario === "disabled") box.policy.initiative = "off";
    box.state.onRefresh = (count) => {
      if (count !== 2) return;
      if (scenario === "revoked") box.state.available = false;
      if (scenario === "changed") box.policy.dailyBudget++;
      if (scenario === "opt-out") box.config[destinationId]?.optOuts.push(speakerId);
    };
    box.clock.now += 90_000;
    await box.restart().sweep();
    expect(box.writes).toEqual([]);
    expect((await box.store.read(box.job.occurrenceId))?.phase).toMatch(/^(skipped|cancelled)$/u);
  });

redisTest("suggest mode offers help without model calls or role inheritance", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  box.policy.initiative = "suggest";
  const worker = box.restart();
  await worker.observe(box.message(question, bot));
  await worker.observe(box.message("Why does my git build fail? no bots please?"));
  await worker.observe(box.message("Why are people like this?"));
  await worker.observe(box.message("Why does my GitHub token fail?"));
  await worker.observe(box.message("Why does my GitHub build fail <@" + bot + ">?"));
  expect(await box.store.read(box.job.occurrenceId)).toBeUndefined();
  await worker.observe(box.original);
  box.clock.now += 90_000;
  await worker.sweep();
  expect(box.model.doGenerateCalls).toHaveLength(0);
  expect(box.writes[0]?.content).toContain("Tag me");
});

redisTest(
  "the existing writer lease fences cooldowns and budget reservations across local midnight",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const { ledger, policy, job } = await fixture(cleanup);
    const second = { ...job, occurrenceId: "other" };
    const midnight = Date.parse("2027-01-12T05:00:00Z");
    policy.dailyBudget = 1;
    const concurrent = await Promise.all(
      [job, second].map((entry) => budget(ledger, entry, policy, midnight - 1, true)),
    );
    expect(concurrent.filter(Boolean)).toHaveLength(1);
    const first = concurrent[0] ? job : second;
    const other = concurrent[0] ? second : job;
    expect(await budget(ledger, first, policy, midnight - 1, true)).toBe(true);
    expect(await budget(ledger, other, policy, midnight - 1)).toBe(false);
    expect(await budget(ledger, first, policy, midnight, true)).toBe(false);
    expect(await budget(ledger, other, policy, midnight)).toBe(false);
    expect(await budget(ledger, other, policy, midnight + 300_000, true)).toBe(true);
    expect(await budget(ledger, first, policy, midnight + 900_000)).toBe(false);
    await ledger.release();
    expect(await budget(ledger, first, policy, midnight + 90_000_000, true)).toBe(false);
  },
);

redisTest(
  "lost Discord acknowledgement leaves an unknown receipt and no second attempt",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await fixture(cleanup);
    box.state.acknowledged = false;
    await box.restart().observe(box.original);
    box.clock.now += 90_000;
    await box.restart().sweep();
    box.clock.now += 90_000;
    await box.restart().sweep();
    expect(box.writes).toHaveLength(1);
    expect((await box.store.read(box.job.occurrenceId))?.phase).toBe("unknown");
  },
);

for (const workflow of ["project", "community"] as const)
  redisTest("Eve's " + workflow + " occurrence uses a single gateway post", async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await fixture(cleanup);
    box.policy.environment = workflow;
    box.recent.clear();
    if (workflow === "community") {
      box.clock.now = Date.parse("2027-01-15T23:05:00Z");
      box.events.set(receipt, {
        id: receipt,
        guildId,
        name: "Hack Night @everyone",
        entityType: GuildScheduledEventEntityType.External,
        status: GuildScheduledEventStatus.Scheduled,
        scheduledStartTimestamp: box.clock.now + 3_600_000,
      });
    }
    const [job] = scheduled(box.clock.now, box.config, () => box.policy);
    if (!job) return panic("Expected a scheduled occurrence");
    expect(await box.store.schedule(job)).toBe(true);
    expect(await box.store.schedule(job)).toBe(false);
    await box.restart().sweep();
    await box.restart().sweep();
    expect(box.writes).toHaveLength(1);
    expect(box.writes[0]?.reply).toBeUndefined();
    expect(box.writes[0]?.nonce).toHaveLength(24);
    expect(box.writes[0]?.content).not.toContain("@everyone");
    expect(box.writes[0]?.content).toContain(
      workflow === "community" ? "discord.com/events/" : "building",
    );
    expect(box.model.doGenerateCalls).toHaveLength(0);
    expect((await box.store.read(job.occurrenceId))?.phase).toBe("completed");
  });

redisTest(
  "a cancelled Hack Night cannot be announced after the gateway prepares a reminder",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await fixture(cleanup);
    box.policy.environment = "community";
    box.clock.now = Date.parse("2027-01-15T23:05:00Z");
    box.events.set(receipt, {
      id: receipt,
      guildId,
      name: "Hack Night",
      entityType: GuildScheduledEventEntityType.External,
      status: GuildScheduledEventStatus.Scheduled,
      scheduledStartTimestamp: box.clock.now + 3_600_000,
    });
    box.state.onRefresh = (count) => {
      const event = box.events.first();
      if (count === 2 && event) event.status = GuildScheduledEventStatus.Canceled;
    };
    const [job] = scheduled(box.clock.now, box.config, () => box.policy);
    if (!job) return panic("Expected a scheduled occurrence");
    expect(await box.store.schedule(job)).toBe(true);
    await box.restart().sweep();
    expect(box.writes).toEqual([]);
    expect((await box.store.read(job.occurrenceId))?.reason).toBe("evidence changed");
  },
);

redisTest("a busy project channel needs no check-in", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  box.policy.environment = "project";
  const [job] = scheduled(box.clock.now, box.config, () => box.policy);
  if (!job) return panic("Expected a scheduled occurrence");
  expect(await box.store.schedule(job)).toBe(true);
  await box.restart().sweep();
  expect(box.writes).toEqual([]);
  expect((await box.store.read(job.occurrenceId))?.reason).toBe("no longer needed");
});

redisTest("the last history read catches an answer during durable submission", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  await box.restart().observe(box.original);
  box.state.onRead = (count) => {
    if (count !== 3) return;
    box.recent.clear();
    box.recent.set(receipt, box.message("That worked, thanks!", speakerId, receipt));
  };
  box.clock.now += 90_000;
  await box.restart().sweep();
  expect(box.writes).toEqual([]);
  expect(await box.store.read(box.job.occurrenceId)).toMatchObject({
    phase: "cancelled",
    reason: "evidence changed during submission",
  });
});
