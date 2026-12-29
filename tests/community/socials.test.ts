/** @fileoverview An opted-in private mirror cannot publish to followers or replay a backlog. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, Client } from "discord.js";

import { verifySocialsAccess } from "../../community/integrations/socials/deliver.ts";
import { pollSocialSource } from "../../community/integrations/socials/poll.ts";
import { createSocialStore } from "../../community/integrations/socials/store.ts";
import type { SocialSource } from "../../community/integrations/socials/types.ts";
import { feedNamespace, socialsSchedules } from "../../community/schedules/socials.ts";
import { socialTarget } from "../../community/socials.ts";
import { DISCORD_IDS, devverId, wackHackerId } from "../../shared/core/discord/constants.ts";
import { redisClient } from "../../shared/core/redis/client.ts";
import { guildId, organizerRole } from "../../shared/discord-members.ts";

const bot = "100000000000000001";
const privateRoom = "100000000000000002";
const publicRoom = "100000000000000003";
const config = {
  DISCORD_BOT_CLIENT_ID: bot,
  DISCORD_CHANNEL_IDS: [privateRoom, publicRoom],
  ORGANIZER_CHANNEL_IDS: [privateRoom],
};
const target = { botId: bot, channelId: privateRoom, crosspost: false };

test("only the original public destination resumes production feed checkpoints", () => {
  const original = {
    botId: wackHackerId,
    channelId: DISCORD_IDS.channels.SOCIALS,
    crosspost: true,
  };
  const legacy = "socials:v1:" + guildId;
  expect(feedNamespace(original)).toBe(legacy);
  expect(feedNamespace({ ...original, botId: devverId })).not.toBe(legacy);
  expect(feedNamespace({ ...original, channelId: publicRoom })).not.toBe(legacy);
  expect(feedNamespace({ ...original, crosspost: false })).not.toBe(legacy);
});

test("an accepted feed target requires an explicit destination and audience", () => {
  const env = { WACK_SOCIALS_CHANNEL_ID: privateRoom };
  expect(socialTarget(config, {})).toMatchObject({ status: "error" });
  expect(socialTarget(config, env)).toEqual(Result.ok(target));
  expect(socialTarget(config, { ...env, WACK_SOCIALS_CROSSPOST: "1" }).isErr()).toBe(true);
  expect(socialTarget({ ...config, DISCORD_CHANNEL_IDS: [] }, env).isErr()).toBe(true);
  expect(
    socialTarget({ ...config, COMMUNITY_CHANNEL_MODES: { [privateRoom]: "shadow" } }, env).isErr(),
  ).toBe(true);
  const publicEnv = { WACK_SOCIALS_CHANNEL_ID: publicRoom };
  expect(socialTarget(config, publicEnv).isErr()).toBe(true);
  expect(socialTarget(config, { ...publicEnv, WACK_SOCIALS_CROSSPOST: "1" })).toEqual(
    Result.ok({ botId: bot, channelId: publicRoom, crosspost: true }),
  );
});

test("access checks reject destination changes after registration", async () => {
  const client = new Client<true>({ intents: [] });
  await using _cleanup = { [Symbol.asyncDispose]: () => client.destroy() };
  Object.assign(client, { user: { id: bot } });
  const permissions = (bitfield: bigint) => ({ bitfield });
  const overrides = [
    { type: 0, id: guildId, deny: permissions(1024n), allow: permissions(0n) },
    { type: 0, id: organizerRole, deny: permissions(0n), allow: permissions(1024n) },
  ];
  const channel = {
    id: privateRoom,
    type: ChannelType.GuildText,
    guildId,
    permissionOverwrites: { cache: overrides },
    permissionsFor: () => ({ has: () => true }),
    guild: {
      roles: { fetch: async () => [{ id: organizerRole, permissions: permissions(1024n) }] },
      members: { fetchMe: async () => ({ id: bot }) },
    },
  };
  Object.assign(client.channels, { fetch: async () => channel });
  expect(await verifySocialsAccess(client, target)).toEqual(Result.ok());
  overrides.push({ type: 0, id: publicRoom, deny: permissions(0n), allow: permissions(1024n) });
  expect((await verifySocialsAccess(client, target)).isErr()).toBe(true);
  expect((await verifySocialsAccess(client, { ...target, crosspost: true })).isErr()).toBe(true);
  channel.type = ChannelType.GuildAnnouncement;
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
