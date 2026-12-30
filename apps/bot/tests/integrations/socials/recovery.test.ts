import { expect, mock, test } from "bun:test";

import { Transient } from "@wack/io/errors.ts";
import { redisClient } from "@wack/io/redis.ts";
import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { MessageFlags, Routes } from "discord-api-types/v10";

import { createSocialDelivery, deliverSocialPosts } from "../../../integrations/socials/deliver.ts";
import { socialEmbed } from "../../../integrations/socials/embeds.ts";
import { createSocialStore } from "../../../integrations/socials/store.ts";
import type { SocialPost, SocialSource } from "../../../integrations/socials/types.ts";

const NOW = Date.parse("2026-10-09T04:31:00Z");
const CHANNEL = "1416915165609463888";
const BOT = "1115068381649961060";
const MESSAGE = "1557952006515916800";
const post: SocialPost = {
  id: "reel-id",
  url: "https://www.instagram.com/reel/example/",
  title: "New Instagram video",
  text: "Come to Hack Night!",
  publishedAt: new Date(NOW - 60_000).toISOString(),
};
const source: SocialSource = {
  id: "instagram",
  account: "account-id",
  name: "Instagram",
  profileUrl: "https://www.instagram.com/purduehackers/",
  history: "paginated",
  read: async () => Result.ok([post]),
};

function discord() {
  const writes: string[] = [];
  const reads: string[] = [];
  const message = {
    id: MESSAGE,
    channel_id: CHANNEL,
    flags: 0,
    author: { id: BOT },
    timestamp: new Date(NOW).toISOString(),
    embeds: [socialEmbed(source, post)],
  };
  const lost = mock(async () => undefined).mockRejectedValue(new Error("lost acknowledgement"));
  const worker = () =>
    createSocialDelivery(
      {
        user: { id: BOT },
        rest: {
          get: async (route) => {
            reads.push(route);
            if (route === Routes.channelMessage(CHANNEL, MESSAGE)) return structuredClone(message);
            if (route === Routes.channelMessages(CHANNEL)) return [structuredClone(message)];
            return panic("Unexpected history route");
          },
          post: async (route) => {
            writes.push(route);
            if (route === Routes.channelMessages(CHANNEL)) return structuredClone(message);
            if (route === Routes.channelMessageCrosspost(CHANNEL, MESSAGE)) return lost();
            return panic("Unexpected write route");
          },
        },
      },
      CHANNEL,
      async () => Result.ok(),
      async () => true,
    );
  return { worker, writes, reads, message };
}

const redisUrl = process.env.REDIS_TEST_URL;
test.skipIf(!redisUrl)(
  "a restarted worker waits for a Discord receipt after a crash during crosspost",
  async () => {
    const target = redisUrl && URL.parse(redisUrl);
    if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
      return panic("Use a disposable loopback REDIS_TEST_URL");
    await using cleanup = new AsyncDisposableStack();
    const first = new RedisClient(target.href);
    cleanup.defer(() => first.close());
    const second = new RedisClient(target.href);
    cleanup.defer(() => second.close());
    const namespace = crypto.randomUUID();
    const key = `${namespace}:${source.id}:${source.account}`;
    cleanup.defer(async () => {
      await second.del(key, key + ":initialized", key + ":lock");
    });
    const initial = createSocialStore(redisClient(first), namespace);
    const { worker, writes, reads, message } = discord();
    const seeded = await initial.run(source, (lease) =>
      lease.save({
        version: 1,
        account: source.account,
        baselineAt: NOW - 60_000,
        checkedAt: NOW,
        pollRetryAt: 0,
        knownIds: [post.id],
        pending: [{ post, attempts: 0, retryAt: NOW }],
      }),
    );
    expect(seeded).toEqual(Result.ok());
    // Drop every save after dispatch, including any in-process error handling.
    const failed = await initial.run(source, (lease) =>
      deliverSocialPosts(
        source,
        {
          ...lease,
          save: async (state) =>
            writes.length < 2
              ? lease.save(state)
              : Result.err(new Transient({ operation: "save", detail: "worker exited" })),
        },
        worker(),
        NOW,
      ),
    );
    expect(failed.isErr()).toBe(true);
    const expected = [
      Routes.channelMessages(CHANNEL),
      Routes.channelMessageCrosspost(CHANNEL, MESSAGE),
    ];
    expect(writes).toEqual(expected);
    const successor = createSocialStore(redisClient(second), namespace);
    const pending = async (ids: string[]) => {
      const checked = await successor.run(source, async (lease) => {
        const loaded = await lease.load();
        if (Result.isError(loaded)) return loaded;
        expect(loaded.value?.version).toBe(ids.length ? 2 : 1);
        expect(loaded.value?.pending.map((row) => row.post.id)).toEqual(ids);
        return Result.ok();
      });
      expect(checked).toEqual(Result.ok());
    };
    const retry = (hours: number) =>
      successor.run(source, (lease) =>
        deliverSocialPosts(source, lease, worker(), NOW + hours * 3_600_000),
      );
    await pending([post.id]);
    for (const hours of [7, 14]) {
      const before = reads.length;
      await retry(hours);
      expect(reads.length).toBeGreaterThan(before);
      expect(writes).toEqual(expected);
      await pending([post.id]);
    }
    message.flags = MessageFlags.Crossposted;
    expect(await retry(21)).toEqual(Result.ok());
    expect(writes).toEqual(expected);
    await pending([]);
  },
);
