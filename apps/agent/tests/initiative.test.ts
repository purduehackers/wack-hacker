/** @fileoverview Rehearse the gateway's initiative against a local SQL store and a fenced Redis writer. */

import { expect, spyOn, test } from "bun:test";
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
  PermissionFlagsBits,
  type MessageCreateOptions,
} from "discord.js";

import schedule from "../agent/schedules/routines.ts";
import { budget, Initiative } from "../gateway/initiative.ts";
import { Intake } from "../gateway/intake.ts";
import { Ledger } from "../gateway/ledger.ts";
import { Relationships } from "../gateway/relationships.ts";
import type { Settings } from "../gateway/settings.ts";
import { guildId, organizerRole } from "../lib/access.ts";
import * as storage from "../lib/database.ts";
import type { ChannelPolicy } from "../lib/policy.ts";
import { reminderScope, saveReminder } from "../lib/reminders.ts";
import { RoutineStore } from "../lib/routine-store.ts";
import { deferHelp, plans, scheduled, triggered } from "../lib/routines.ts";

const migration = await Bun.file(
  join(import.meta.dir, "../../../migrations/0005_routines.sql"),
).text();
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

function overwrites(anotherRole: boolean) {
  const deny = {
    id: guildId,
    type: 0,
    allow: { bitfield: 0n },
    deny: { bitfield: PermissionFlagsBits.ViewChannel },
  };
  const grant = {
    id: anotherRole ? sourceId : organizerRole,
    type: 0,
    allow: { bitfield: PermissionFlagsBits.ViewChannel },
    deny: { bitfield: 0n },
  };
  return { cache: [deny, grant] };
}

function discord() {
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: bot } });
  const writes: MessageCreateOptions[] = [];
  const state = {
    available: true,
    privateRoom: false,
    member: true,
    anotherRole: false,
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
        fetch: async ({ user }: { user: string }) => ({
          id: user,
          user: { bot: user === bot },
          roles: { cache: new Set(state.member ? [organizerRole] : []) },
        }),
        resolve: () => undefined,
      },
      scheduledEvents: { fetch: async () => events },
    },
    get permissionOverwrites() {
      return overwrites(state.anotherRole);
    },
    permissionsFor: (subject: { id: string }) => ({
      has: () => state.available && !(state.privateRoom && subject.id === guildId),
    }),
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
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../../migrations/0010_routines.sql")).text(),
  );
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
    EVE_SERVICE_URL: "http://127.0.0.1",
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
    REDIS_URL: target.href,
  };
  const config = plans(JSON.stringify({ [destinationId]: definition }));
  const clock = { now: start };
  const box = discord();
  cleanup.defer(() => box.client.destroy());
  const model = response();
  const restart = (
    options: Pick<
      NonNullable<ConstructorParameters<typeof Initiative>[3]>,
      "signal" | "audit"
    > = {},
  ) =>
    new Initiative(box.client, settings, ledger, {
      ...options,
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
  return { ...box, db, policy, config, clock, settings, ledger, store, model, restart, job };
}

async function privateFixture(cleanup: AsyncDisposableStack, kind: "provider-event" | "reminder") {
  const box = await fixture(cleanup);
  const plan = box.config[destinationId];
  if (!plan) return panic("Expected a test plan");
  plan.routines = [kind];
  box.settings.ORGANIZER_CHANNEL_IDS = [destinationId];
  box.policy.environment = "organizer";
  box.policy.capabilities.push("organization.read", "organization.draft", "organization.write");
  box.state.privateRoom = true;
  return box;
}

redisTest("an organizer draft depends on the discussion that prompted it", async () => {
  await using cleanup = new AsyncDisposableStack();
  for (const removed of [false, true]) {
    const box = await privateFixture(cleanup, "reminder");
    box.config[destinationId]?.routines.push("unanswered-help");
    const message = box.message(
      "The welcome blurb is still missing and the doors open in ten minutes",
    );
    const previous = box.message(
      "We are hosting a soldering workshop for beginners",
      receipt,
      "1592317181942000000",
    );
    box.recent.set(message.id, message);
    box.recent.set(previous.id, previous);
    box.state.onRead = (count) => {
      if (removed && count === 2) box.recent.delete(previous.id);
    };
    await box.restart().observe(message);
    box.clock.now += 90_000;
    await box.restart().sweep();
    const prompt = JSON.stringify(box.model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("soldering workshop");
    expect(prompt).not.toContain(receipt);
    expect(box.writes).toHaveLength(Number(!removed));
  }
});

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
  "opt-out",
  "disabled",
  "organizer",
] as const)
  redisTest("proactive help fails closed when " + scenario, async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await fixture(cleanup);
    await box.restart().observe(box.original);
    if (scenario === "deleted") box.recent.clear();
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

redisTest("suggest mode considers context without tools or role inheritance", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  box.policy.initiative = "suggest";
  const worker = box.restart();
  await worker.observe(box.message(question, bot));
  await worker.observe(box.message("Why does my git build fail? no bots please?"));
  await worker.observe(box.message("Why does my GitHub token fail?"));
  await worker.observe(box.message("Why does my GitHub build fail <@" + bot + ">?"));
  expect(await box.store.read(box.job.occurrenceId)).toBeUndefined();
  await worker.observe(box.original);
  box.clock.now += 90_000;
  await worker.sweep();
  expect(box.model.doGenerateCalls).toHaveLength(1);
  expect(box.model.doGenerateCalls[0]?.tools ?? []).toHaveLength(0);
  expect(box.writes[0]?.content).toBe(answer);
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

const finding = {
  key: "a".repeat(48),
  text: "The event records disagree. Here's a suggested correction.",
};

const calendar = "wait does the website still have the wrong room for hack night";

for (const situation of ["valid", "answered", "deleted", "revoked", "unavailable"] as const)
  redisTest("an organizer's calendar question is rechecked when " + situation, async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await privateFixture(cleanup, "provider-event");
    const inquiry = box.message(calendar);
    box.recent.set(inquiry.id, inquiry);
    const listings = [finding];
    const options = { audit: async () => listings.at(0) };
    const worker = box.restart(options);
    const intake = new Intake(box.settings, new Relationships(box.ledger));
    expect(await intake.receive(inquiry, (message) => worker.observe(message))).toBe("ignore");
    expect(box.writes).toHaveLength(0);
    const key = "provider-event:" + destinationId + ":" + finding.key;
    const queued = await box.store.read(key);
    expect(queued).toMatchObject({ phase: "scheduled", sourceId, scheduledAt: start + 90_000 });
    expect(queued?.speakerId).toBeUndefined();
    box.state.onRefresh = (count) => {
      if (count !== 4) return;
      if (situation === "unavailable") listings.pop();
      if (situation === "revoked") box.state.member = false;
      if (situation === "deleted") box.recent.clear();
      if (situation === "answered")
        box.recent.set(receipt, box.message("got it", receipt, "1592317181952000009"));
    };
    box.clock.now += 90_000;
    await box.restart(options).sweep();
    const settled = await box.store.read(key);
    if (situation === "valid") {
      expect(box.writes).toHaveLength(1);
      expect(box.writes[0]?.reply?.messageReference).toBe(sourceId);
      expect(settled).toMatchObject({ phase: "completed", reason: receipt });
    } else {
      expect(box.writes).toHaveLength(0);
      expect(settled?.phase).toBe("cancelled");
    }
    expect(box.model.doGenerateCalls).toHaveLength(0);
  });

redisTest("an ambient question never grants calendar authority or bypasses opt-outs", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await privateFixture(cleanup, "provider-event");
  let reads = 0;
  const worker = box.restart({
    audit: async () => {
      reads++;
      return finding;
    },
  });
  const plan = box.config[destinationId];
  if (!plan) return panic("Missing calendar policy");
  await worker.observe(box.message("is the hack night room booked?"));
  await worker.observe(box.message("no bots " + calendar + "?"));
  await worker.observe(box.message(calendar, bot));
  plan.optOuts.push(speakerId);
  await worker.observe(box.message(calendar));
  plan.optOuts.pop();
  box.state.member = false;
  await worker.observe(box.message(calendar));
  expect(box.state.refreshes).toBe(1);
  expect(reads).toBe(0);
  expect(box.writes).toHaveLength(0);
});

redisTest(
  "a provider signal waits for organizers and publishes one verified draft across handoffs",
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await privateFixture(cleanup, "provider-event");
    const reads: number[] = [];
    const options = {
      audit: async () => {
        reads.push(box.clock.now);
        return finding;
      },
    };
    const worker = box.restart(options);
    await worker.providerEvent();
    await box.restart(options).providerEvent();
    expect(reads).toHaveLength(1);
    expect(box.writes).toHaveLength(0);
    const key = "provider-event:" + destinationId + ":" + finding.key;
    expect(await box.store.read(key)).toMatchObject({
      phase: "scheduled",
      scheduledAt: start + 90_000,
    });
    box.clock.now += 90_000;
    await box.restart(options).sweep();
    box.clock.now += 600_000;
    await box.restart(options).providerEvent();
    expect(box.writes).toHaveLength(1);
    expect(box.writes[0]?.content).toBe(finding.text);
    expect(box.writes[0]?.allowedMentions?.parse).toEqual([]);
    expect(await box.store.read(key)).toMatchObject({ phase: "completed", reason: receipt });
    expect(box.model.doGenerateCalls).toHaveLength(0);
  },
);

for (const failure of ["new listing", "answered", "public", "unexpected reader", "outage"] as const)
  redisTest("a provider draft cannot survive " + failure, async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await privateFixture(cleanup, "provider-event");
    let reads = 0;
    const worker = box.restart({
      audit: async () => {
        reads++;
        if (reads === 4 && failure === "outage") return panic("Fixture provider disconnected");
        return reads >= 4 && failure === "new listing"
          ? { ...finding, key: "b".repeat(48) }
          : finding;
      },
    });
    await worker.providerEvent();
    box.state.onRefresh = (count) => {
      if (count !== 4) return;
      if (failure === "public") box.state.privateRoom = false;
      if (failure === "unexpected reader") box.state.anotherRole = true;
      if (failure === "answered")
        box.recent.set(
          receipt,
          box.message("Fixed the listings!", speakerId, "1592317181952000009"),
        );
    };
    box.clock.now += 90_000;
    await worker.sweep();
    expect(box.writes).toHaveLength(0);
    const status = await box.store.read("provider-event:" + destinationId + ":" + finding.key);
    expect(status?.phase).toBe("cancelled");
  });

for (const mode of ["approved", "revoked", "cancelled"] as const)
  redisTest("a " + mode + " custom reminder rechecks the exact owner and revision", async () => {
    await using cleanup = new AsyncDisposableStack();
    const box = await privateFixture(cleanup, "reminder");
    const environment = {
      DISCORD_BOT_CLIENT_ID: bot,
      DISCORD_CHANNEL_IDS: destinationId,
      ORGANIZER_CHANNEL_IDS: destinationId,
      WACK_CHANNEL_POLICY: JSON.stringify({ [destinationId]: box.policy }),
      WACK_ROUTINES: JSON.stringify(box.config),
    };
    for (const [name, value] of Object.entries(environment)) {
      const older = process.env[name];
      cleanup.defer(() => {
        if (older === undefined) delete process.env[name];
        else process.env[name] = older;
      });
      process.env[name] = value;
    }
    for (const name of ["0003_memory", "0004_operations", "0011_reminders"])
      await box.db.executeMultiple(
        await Bun.file(join(import.meta.dir, "../../../migrations/" + name + ".sql")).text(),
      );
    const time = spyOn(Date, "now").mockImplementation(() => box.clock.now);
    cleanup.defer(() => time.mockRestore());
    const db = spyOn(storage, "database").mockReturnValue(box.db);
    cleanup.defer(() => db.mockRestore());
    const target = reminderScope(speakerId, destinationId);
    if (!target) return panic("Missing reminder grant");
    const action = {
      action: "create",
      text: "Pack the soldering irons.",
      schedule: { type: "once", runAt: new Date(start + 60_000).toISOString() },
    } as const;
    const saved = await saveReminder(box.db, target, action, "a".repeat(64), start);
    if (!saved) return panic("Missing reminder receipt");
    box.clock.now += 60_000;
    const tick = () =>
      schedule.run({
        to: () => panic("Unexpected agent prompt"),
        waitUntil: () => panic("Unexpected detached work"),
        appAuth: {
          principalType: "runtime",
          principalId: "eve:app",
          authenticator: "app",
          attributes: {},
        },
      });
    await tick();
    await tick();
    const pending = await box.store.due(box.clock.now);
    expect(pending).toHaveLength(1);
    const job = pending[0];
    if (!job) return panic("Missing reminder job");
    if (mode === "cancelled")
      await saveReminder(
        box.db,
        target,
        { action: "cancel", ...saved },
        "b".repeat(64),
        box.clock.now,
      );
    if (mode === "revoked")
      box.state.onRefresh = (count) => {
        if (count === 3) box.state.member = false;
      };
    await box.restart().sweep();
    await box.restart().sweep();
    const status = await box.store.read(job.occurrenceId);
    if (mode === "approved") {
      expect(box.writes).toHaveLength(1);
      expect(box.writes.at(0)?.content).toBe(action.text);
      expect(status?.phase).toBe("completed");
    } else {
      expect(box.writes).toHaveLength(0);
      expect(status?.phase).toBe(mode === "revoked" ? "cancelled" : "skipped");
    }
  });

redisTest("a lost commitment thread never exposes its text in the parent", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  box.policy.environment = "project";
  box.policy.memory = "project";
  box.policy.capabilities.push("memory.propose");
  const plan = box.config[destinationId];
  if (!plan) return panic("Missing plan");
  plan.routines = ["commitment-due"];
  const job = triggered(
    "commitment-due",
    { destinationId, speakerId, key: "test:1", scheduledAt: start },
    plan,
    box.policy,
  );
  if (!job) return panic("Missing due commitment");
  await box.store.schedule(job);
  await box
    .restart({ signal: async () => ({ channel: sourceId, text: "Private conversation" }) })
    .sweep();
  expect(box.writes).toHaveLength(0);
  expect((await box.store.read(job.occurrenceId))?.phase).toBe("cancelled");
});

redisTest("a slow final source check cannot publish after its SQL claim expires", async () => {
  await using cleanup = new AsyncDisposableStack();
  const box = await fixture(cleanup);
  const worker = box.restart();
  await worker.observe(box.original);
  box.clock.now += 90_000;
  box.state.onRead = (count) => {
    if (count === 3) box.clock.now += 60_000;
  };
  await worker.sweep();
  await box.restart().sweep();
  expect(box.writes).toHaveLength(0);
  expect((await box.store.read(box.job.occurrenceId))?.phase).toBe("unknown");
});
