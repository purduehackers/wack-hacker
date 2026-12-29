import { expect, mock, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, Client, DiscordAPIError, type ThreadChannel } from "discord.js";

import { setReminders } from "../../shared/core/commit-overflow.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { wireNull } from "../../shared/core/json.ts";
import { redisClient } from "../../shared/core/redis/client.ts";
import {
  dayEnds,
  dayOf,
  reminderMessage,
  reminderPlan,
  reminderSchedules,
  remindThread,
  shouldCatchUp,
  timeLeft,
} from "./commit-overflow-reminders.ts";

const OWNER = "maker";
const bridge = { secret: "a".repeat(32), optedOut: async () => false };

function isPublicThread(value: { type: ChannelType }): value is ThreadChannel {
  return (
    value.type === ChannelType.PublicThread &&
    "messages" in value &&
    "guild" in value &&
    "send" in value
  );
}

function project(options: {
  readonly created: number;
  readonly posts?: readonly { id: string; posted: number; marked?: boolean }[];
  readonly archived?: boolean;
  readonly owner?: string;
  readonly id?: string;
}) {
  const owner = options.owner ?? OWNER;
  const sent: string[] = [];
  const starter = {
    id: options.id ?? "topic",
    author: { id: owner, username: owner, avatar: "a".repeat(32), bot: false },
    createdTimestamp: options.created,
    attachments: new Map(),
    cleanContent: "starter",
    content: "starter",
    messageSnapshots: new Map(),
    reactions: { cache: new Map() },
  };
  const messages = new Map<string, unknown>([[starter.id, starter]]);
  for (const post of options.posts ?? []) {
    const cache = new Map<string, unknown>();
    if (post.marked)
      cache.set("🟩", {
        emoji: { name: "🟩" },
        users: { fetch: async () => new Map([[owner, { id: owner, bot: false }]]) },
      });
    messages.set(post.id, {
      id: post.id,
      author: { id: owner, username: owner, avatar: "a".repeat(32), bot: false },
      createdTimestamp: post.posted,
      attachments: new Map(),
      cleanContent: post.id,
      content: post.id,
      messageSnapshots: new Map(),
      reactions: { cache },
    });
  }
  const thread = {
    id: starter.id,
    guildId: DISCORD_GUILD_ID,
    ownerId: owner,
    name: "My project",
    parentId: DISCORD_IDS.channels.COMMIT_OVERFLOW,
    type: ChannelType.PublicThread,
    archived: options.archived ?? false,
    createdTimestamp: options.created,
    client: { user: { id: "bot" } },
    guild: { members: { fetch: async () => ({ roles: { cache: new Set() } }) } },
    messages: { fetch: async () => messages },
    send: mock(async ({ content }: { content: string }) => {
      sent.push(content);
      return { id: "reminder" };
    }),
  };
  if (!isPublicThread(thread)) return panic("Invalid forum fixture");
  return { thread, sent };
}

function memory(disabled: string[] = []) {
  const off = new Set(disabled);
  const claimed = new Set<string>();
  return {
    exists: async (key: string) => Number(claimed.has(key)),
    sismember: async (_set: string, id: string) => Number(off.has(id)),
    set: async (claim: string, _value: unknown, options?: { nx?: boolean }) => {
      if (options?.nx && claimed.has(claim)) return wireNull;
      claimed.add(claim);
      return "OK";
    },
    del: async (claim: string) => Number(claimed.delete(claim)),
  };
}

test("a Commit Overflow day runs from 6 am to 6 am Indianapolis time", () => {
  expect(dayOf(Date.parse("2026-12-21T18:00:00-05:00"))).toBe("2026-12-21");
  expect(dayOf(Date.parse("2026-12-22T05:59:00-05:00"))).toBe("2026-12-21");
  expect(dayOf(Date.parse("2026-12-22T06:00:00-05:00"))).toBe("2026-12-22");
  expect(dayEnds("2026-12-21")).toBe(Date.parse("2026-12-22T06:00:00-05:00"));
  expect(dayEnds("2026-12-21")).toBe(Date.parse("2026-12-21T18:00:00-05:00") + 12 * 60 * 60 * 1000);
});

test("catch-up stays open overnight until the next Indianapolis reset", () => {
  expect(shouldCatchUp(Date.parse("2026-12-23T00:00:00-05:00"))).toBe(true);
  expect(shouldCatchUp(Date.parse("2026-12-23T05:59:59-05:00"))).toBe(true);
  expect(shouldCatchUp(Date.parse("2026-12-23T06:00:00-05:00"))).toBe(false);
  expect(shouldCatchUp(Date.parse("2027-01-12T06:00:00-05:00"))).toBe(false);
});

test("opening-day attribution cannot trigger a production ping before opening", async () => {
  const now = () => Date.parse("2026-12-20T18:00:00-05:00");
  expect(shouldCatchUp(now())).toBe(false);
  expect(shouldCatchUp(Date.parse("2026-12-21T05:59:59-05:00"))).toBe(false);
  expect(shouldCatchUp(Date.parse("2026-12-21T06:00:00-05:00"))).toBe(true);
  const { thread, sent } = project({ created: now() });
  expect(await remindThread(thread, { redis: memory(), bridge, now })).toEqual(Result.ok(false));
  expect(sent).toEqual([]);
});

test("a malformed or nonexistent day has no reset", () => {
  expect(dayEnds("a")).toBeUndefined();
  expect(dayEnds("2026-02-30")).toBeUndefined();
});

test("a malformed day has no countdown", () => {
  expect(timeLeft(-3, "a")).toBe("no deadline");
});

test("a malformed day cannot generate a reminder", () => {
  expect(reminderMessage("a", "a", false)).toBe(
    "There is no Commit Overflow deadline for this day.",
  );
});

test("reminders skip a day that already has a commit and hint after two missed days", () => {
  expect(
    reminderPlan({
      today: "2026-12-23",
      committed: new Set(["2026-12-23"]),
      joined: "2026-12-21",
      enabled: true,
    }),
  ).toEqual({ ping: false, hint: false });
  expect(
    reminderPlan({
      today: "2026-12-22",
      committed: new Set(["2026-12-21"]),
      joined: "2026-12-21",
      enabled: true,
    }),
  ).toEqual({ ping: true, hint: false });
  expect(
    reminderPlan({
      today: "2026-12-23",
      committed: new Set(),
      joined: "2026-12-21",
      enabled: true,
    }),
  ).toEqual({ ping: true, hint: true });
  expect(
    reminderPlan({
      today: "2026-12-23",
      committed: new Set(),
      joined: "2026-12-23",
      enabled: true,
    }),
  ).toEqual({ ping: true, hint: false });
  expect(
    reminderPlan({
      today: "2026-12-23",
      committed: new Set(),
      joined: "2026-12-21",
      enabled: false,
    }),
  ).toEqual({ ping: false, hint: false });
});

test("the reminder names however much time is left", () => {
  expect(timeLeft(Date.parse("2026-12-21T18:00:00-05:00"), "2026-12-21")).toBe("12 hours");
  expect(timeLeft(Date.parse("2026-12-21T16:12:00-05:00"), "2026-12-21")).toBe(
    "13 hours and 48 minutes",
  );
  expect(timeLeft(Date.parse("2026-12-22T05:01:00-05:00"), "2026-12-21")).toBe("59 minutes");
  expect(shouldCatchUp(Date.parse("2026-12-21T16:12:00-05:00"))).toBe(true);
  expect(shouldCatchUp(Date.parse("2026-12-22T16:12:00-05:00"))).toBe(false);
  expect(shouldCatchUp(Date.parse("2026-12-22T18:00:00-05:00"))).toBe(true);
});

test("the disable hint names the notifications command", () => {
  const now = Date.parse("2026-12-23T18:00:00-05:00");
  const reset = Math.floor(Date.parse("2026-12-24T06:00:00-05:00") / 1000);
  expect(reminderMessage(OWNER, "2026-12-23", false, undefined, now)).toBe(
    `<@${OWNER}> 12 hours left to commit today! Post an update in this thread and react with 🟩 to count it. The day resets at <t:${reset}>.`,
  );
  expect(reminderMessage(OWNER, "2026-12-23", true, "123456789012345678", now)).toBe(
    `<@${OWNER}> 12 hours left to commit today! Post an update in this thread and react with 🟩 to count it. The day resets at <t:${reset}>.\n\n-# HINT: If you want to stop these reminders, use </commit-overflow notifications:123456789012345678> enable:false.`,
  );
  expect(reminderMessage(OWNER, "2026-12-23", false, undefined, now)).not.toContain("enable:false");
});

test("the 6 pm ping goes to the project thread only when today is still open", async () => {
  const now = () => Date.parse("2026-12-21T18:00:00-05:00");
  const open = project({ created: Date.parse("2026-12-21T12:00:00-05:00") });
  expect(await remindThread(open.thread, { redis: memory(), bridge, now })).toEqual(
    Result.ok(true),
  );
  expect(open.sent[0]).toContain(`<@${OWNER}>`);
  expect(open.sent[0]).toContain("12 hours left to commit today");
  expect(open.sent[0]).toContain("<t:");
  expect(open.sent[0]).not.toContain("enable:false");

  const done = project({
    created: Date.parse("2026-12-21T12:00:00-05:00"),
    posts: [{ id: "today", posted: Date.parse("2026-12-21T15:00:00-05:00"), marked: true }],
  });
  expect(await remindThread(done.thread, { redis: memory(), bridge, now })).toEqual(
    Result.ok(false),
  );
  expect(done.sent).toEqual([]);
});

test("publishing opt-out blocks reminders even when notifications are enabled", async () => {
  const { thread, sent } = project({ created: Date.parse("2026-12-21T12:00:00-05:00") });
  const optedOut = mock(async (id: string) => id === OWNER);
  const result = await remindThread(thread, {
    redis: memory(),
    bridge: { ...bridge, optedOut },
    now: () => Date.parse("2026-12-21T18:00:00-05:00"),
  });
  expect(result).toEqual(Result.ok(false));
  expect(optedOut).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([]);
});

test("a definitive Discord rejection releases the claim for one successful retry that day", async () => {
  const { thread, sent } = project({ created: Date.parse("2026-12-21T12:00:00-05:00") });
  const deps = { redis: memory(), bridge, now: () => Date.parse("2026-12-21T18:00:00-05:00") };
  thread.send.mockRejectedValueOnce(
    new DiscordAPIError(
      { code: 50_013, message: "Missing Permissions" },
      50_013,
      403,
      "POST",
      "https://discord.com/api/v10/channels/1/messages",
      {},
    ),
  );
  const failed = await remindThread(thread, deps);
  expect(failed).toMatchObject({
    status: "error",
    error: { _tag: "Transient" },
  });
  expect(sent).toEqual([]);
  expect(await remindThread(thread, deps)).toEqual(Result.ok(true));
  expect(await remindThread(thread, deps)).toEqual(Result.ok(false));
  expect(sent).toHaveLength(1);
});

test("a missing acknowledgement keeps the claim for the whole season day", async () => {
  const created = Date.parse("2026-12-23T18:00:00-05:00");
  const { thread } = project({ created });
  const redis = memory();
  thread.send.mockRejectedValueOnce(new Error("Lost acknowledgement"));
  const first = await remindThread(thread, { redis, bridge, now: () => created });
  expect(first.isErr()).toBe(true);
  const reboot = await remindThread(thread, { redis, bridge, now: () => created + 3_600_000 });
  expect(reboot).toEqual(Result.ok(false));
  expect(thread.send).toHaveBeenCalledTimes(1);
  const tomorrow = await remindThread(thread, { redis, bridge, now: () => created + 86_400_000 });
  expect(tomorrow).toEqual(Result.ok(true));
  expect(thread.send).toHaveBeenCalledTimes(2);
});

test("an incomplete acknowledgement cannot confirm a ping or permit another send", async () => {
  const now = () => Date.parse("2026-12-23T18:00:00-05:00");
  const { thread } = project({ created: now() });
  const redis = memory();
  thread.send.mockResolvedValueOnce({ id: "" });
  const first = await remindThread(thread, { redis, bridge, now });
  expect(first.isErr()).toBe(true);
  expect(await remindThread(thread, { redis, bridge, now })).toEqual(Result.ok(false));
  expect(thread.send).toHaveBeenCalledTimes(1);
});

test("an opt-out or lease loss after claim prevents the ping", async () => {
  const created = Date.parse("2026-12-23T18:00:00-05:00");
  const { thread, sent } = project({ created });
  const redis = memory();
  const now = () => created;
  const optedOut = mock(async () => true).mockResolvedValueOnce(false);
  expect(await remindThread(thread, { redis, bridge: { ...bridge, optedOut }, now })).toEqual(
    Result.ok(false),
  );
  const sismember = mock(async () => 1).mockResolvedValueOnce(0);
  expect(await remindThread(thread, { redis: { ...redis, sismember }, bridge, now })).toEqual(
    Result.ok(false),
  );
  const active = mock(async () => false);
  expect(await remindThread(thread, { redis, bridge: { ...bridge, active }, now })).toEqual(
    Result.ok(false),
  );
  expect(active).toHaveBeenCalledTimes(1);
  const publishable = mock(async () => false);
  expect(await remindThread(thread, { redis, bridge: { ...bridge, publishable }, now })).toEqual(
    Result.ok(false),
  );
  expect(publishable).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([]);
  const concurrent = await Promise.all([
    remindThread(thread, { redis, bridge, now }),
    remindThread(thread, { redis, bridge, now }),
  ]);
  expect(concurrent.filter((result) => result.isOk() && result.value)).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test("a scan that crosses six in the morning cannot send yesterday's reminder", async () => {
  const created = Date.parse("2026-12-24T05:59:59-05:00");
  const { thread, sent } = project({ created });
  const now = mock(() => created + 2000).mockReturnValueOnce(created);
  expect(await remindThread(thread, { redis: memory(), bridge, now })).toEqual(Result.ok(false));
  expect(sent).toEqual([]);
});

const redisUrl = process.env.REDIS_TEST_URL;
test.skipIf(!redisUrl)(
  "two Redis writers honor one preference and one reminder claim",
  async () => {
    const target = redisUrl && URL.parse(redisUrl);
    if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
      return panic("Use a disposable loopback REDIS_TEST_URL");
    await using cleanup = new AsyncDisposableStack();
    const first = new RedisClient(target.href);
    cleanup.defer(() => first.close());
    const second = new RedisClient(target.href);
    cleanup.defer(() => second.close());
    const owner = crypto.randomUUID();
    const now = () => Date.parse("2026-12-23T22:00:00-05:00");
    const { thread, sent } = project({ id: crypto.randomUUID(), owner, created: now() });
    const redis = redisClient(first);
    const successor = redisClient(second);
    const key = "wack:commit-overflow:reminded:v1:" + thread.id + ":" + dayOf(now());
    cleanup.defer(async () => {
      await setReminders(redis, owner, true);
      await redis.del(key);
    });
    await setReminders(redis, owner, false);
    expect(await remindThread(thread, { redis: successor, bridge, now })).toEqual(Result.ok(false));
    await setReminders(successor, owner, true);
    const race = await Promise.all(
      [redis, successor].map((store) => remindThread(thread, { redis: store, bridge, now })),
    );
    expect(race.filter((entry) => entry.isOk() && entry.value)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(await redis.pttl(key)).toBeGreaterThan(86_400_000);
    expect(await remindThread(thread, { redis: successor, bridge, now })).toEqual(Result.ok(false));
    expect(sent).toHaveLength(1);
  },
);

test("a restart catches up once per day and only under the current lease", async () => {
  await using cleanup = new AsyncDisposableStack();
  const created = Date.parse("2026-12-23T18:08:00-05:00");
  const clock = spyOn(Date, "now").mockReturnValue(created);
  cleanup.defer(() => clock.mockRestore());
  const { thread, sent } = project({ created });
  const redis = memory();
  const client = new Client<true>({ intents: [] });
  cleanup.defer(() => client.destroy());
  const forum = {
    id: DISCORD_IDS.channels.COMMIT_OVERFLOW,
    type: ChannelType.GuildForum,
    guildId: DISCORD_GUILD_ID,
    threads: {
      fetchActive: mock(async () => ({ threads: new Map([[thread.id, thread]]) })),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };
  Object.assign(client.channels, { fetch: async () => forum });
  Object.assign(client.guilds, { fetch: async () => ({ commands: { fetch: async () => [] } }) });
  const context = { client, renew: async () => true };
  const [, early] = reminderSchedules(bridge, redis);
  expect((await early.run({ client, renew: async () => false })).isErr()).toBe(true);
  expect(forum.threads.fetchActive).not.toHaveBeenCalled();
  expect(sent).toHaveLength(0);
  clock.mockReturnValue(created + 15 * 60_000);
  expect((await early.run(context)).isOk()).toBe(true);
  expect(sent).toHaveLength(1);
  expect((await early.run(context)).isOk()).toBe(true);
  expect(forum.threads.fetchActive).toHaveBeenCalledTimes(1);
  const [scheduled, restarted] = reminderSchedules(bridge, redis);
  expect((await restarted.run(context)).isOk()).toBe(true);
  expect(sent).toHaveLength(1);
  clock.mockReturnValue(created + 86_400_000);
  expect(scheduled.cron).toBe("0 18 * * *");
  const scan = scheduled.run(context);
  clock.mockReturnValue(created + 86_400_000 + 16 * 60_000);
  expect((await restarted.run(context)).isOk()).toBe(true);
  expect((await scan).isOk()).toBe(true);
  expect((await restarted.run(context)).isOk()).toBe(true);
  expect(forum.threads.fetchActive).toHaveBeenCalledTimes(3);
  expect(sent).toHaveLength(2);
});

test("after two missed days the ping includes the disable hint", async () => {
  const now = () => Date.parse("2026-12-23T18:00:00-05:00");
  const idle = project({ created: Date.parse("2026-12-21T12:00:00-05:00") });
  expect(
    await remindThread(idle.thread, {
      redis: memory(),
      bridge,
      now,
      commandId: "123456789012345678",
    }),
  ).toEqual(Result.ok(true));
  expect(idle.sent[0]).toContain("-# HINT:");
  expect(idle.sent[0]).toContain("</commit-overflow notifications:123456789012345678>");
  expect(idle.sent[0]).toContain("enable:false");

  const disabled = project({ created: Date.parse("2026-12-21T12:00:00-05:00") });
  expect(await remindThread(disabled.thread, { redis: memory([OWNER]), bridge, now })).toEqual(
    Result.ok(false),
  );
  expect(disabled.sent).toEqual([]);
});
