/** @fileoverview Only the original feed resumes production announcements. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, Client } from "discord.js";

import { verifySocialsAccess } from "../../community/integrations/socials/deliver.ts";
import { pollSocialSource } from "../../community/integrations/socials/poll.ts";
import { createSocialStore } from "../../community/integrations/socials/store.ts";
import type { SocialSource } from "../../community/integrations/socials/types.ts";
import { feedNamespace, socialsSchedules } from "../../community/schedules/socials.ts";
import { DISCORD_IDS, wackHackerId } from "../../shared/core/discord/constants.ts";
import { redisClient } from "../../shared/core/redis/client.ts";
import { guildId } from "../../shared/discord-members.ts";

const bot = "100000000000000001";
const room = "100000000000000002";
const publicRoom = "100000000000000003";
const target = { botId: bot, channelId: room };

test("only the original public destination resumes production feed checkpoints", () => {
  const original = {
    botId: wackHackerId,
    channelId: DISCORD_IDS.channels.SOCIALS,
  };
  const legacy = "socials:v1:" + guildId;
  expect(feedNamespace(original)).toBe(legacy);
  expect(feedNamespace({ ...original, botId: bot })).not.toBe(legacy);
  expect(feedNamespace({ ...original, channelId: publicRoom })).not.toBe(legacy);
});

test("access checks reject destination changes after registration", async () => {
  const client = new Client<true>({ intents: [] });
  await using _cleanup = { [Symbol.asyncDispose]: () => client.destroy() };
  Object.assign(client, { user: { id: bot } });
  const channel = {
    id: room,
    type: ChannelType.GuildAnnouncement,
    guildId,
    permissionsFor: () => ({ has: () => true }),
    guild: {
      roles: { everyone: { id: guildId } },
      members: { fetchMe: async () => ({ id: bot }) },
    },
  };
  Object.assign(client.channels, { fetch: async () => channel });
  expect(await verifySocialsAccess(client, target)).toEqual(Result.ok());
  channel.type = ChannelType.GuildText;
  expect((await verifySocialsAccess(client, target)).isErr()).toBe(true);
});

const url = process.env.REDIS_TEST_URL;
test.skipIf(!url)("Redis isolates feed baselines and preserves lost-queue evidence", async () => {
  const local = url && URL.parse(url);
  if (!local || local.protocol !== "redis:" || local.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  const socket = new RedisClient(local.href);
  const namespace = "test:" + crypto.randomUUID();
  const key = namespace + ":blog:articles";
  await using _cleanup = {
    async [Symbol.asyncDispose]() {
      await socket.del(key, key + ":lock", key + ":initialized");
      socket.close();
    },
  };
  const redis = redisClient(socket);
  const schedules = (allowRefresh?: boolean) =>
    socialsSchedules(
      redis,
      target,
      () => false,
      allowRefresh === undefined
        ? undefined
        : { accountId: "123", token: "fixture-token", allowRefresh },
    );
  expect(schedules().map((entry) => entry.name)).toEqual([
    "socials-poll-youtube",
    "socials-deliver-youtube",
    "socials-poll-blog",
    "socials-deliver-blog",
  ]);
  expect(schedules(false)).toHaveLength(6);
  expect(schedules(true).at(-1)).toMatchObject({
    name: "socials-instagram-refresh",
    cron: "15 9 * * *",
  });
  const now = Date.now();
  const items = [
    {
      id: "first",
      url: "https://blog.purduehackers.com/first",
      title: "first",
      text: "",
      publishedAt: new Date(now - 1000).toISOString(),
    },
  ];
  const source: SocialSource = {
    id: "blog",
    name: "Blog",
    account: "articles",
    profileUrl: "https://blog.purduehackers.com/",
    history: "window",
    read: async () => Result.ok(items),
  };
  const poll = (at: number) =>
    createSocialStore(redis, namespace).run(source, (lease) => pollSocialSource(source, lease, at));
  expect(await poll(now)).toEqual(Result.ok());
  expect(await redis.get(key)).toMatchObject({ knownIds: ["first"], pending: [] });
  items.push({
    id: "new",
    url: "https://blog.purduehackers.com/new",
    title: "new",
    text: "",
    publishedAt: new Date(now + 1000).toISOString(),
  });
  expect(await poll(now + 2000)).toEqual(Result.ok());
  expect(await poll(now + 3000)).toEqual(Result.ok());
  expect(await redis.get(key)).toMatchObject({
    knownIds: ["first", "new"],
    pending: [{ post: { id: "new" } }],
  });
  await socket.del(key);
  expect(await poll(now + 4000)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
});
