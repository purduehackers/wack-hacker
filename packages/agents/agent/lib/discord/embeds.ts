/**
 * Discord embeds queued for one reply.
 *
 * A tool can't write to Discord itself without racing the bot's renderer, so
 * it leaves its embed here under the turn's dispatch id. The render publisher
 * reads them when the turn completes and the bot sets them on the final reply,
 * the same way chart files ride along as attachments.
 *
 * Entries are keyed by tool call, so a retried call replaces its own embed
 * instead of adding a second copy.
 */

import type { RedisClient } from "@repo/shared/redis";
import { MAX_EMBEDS, renderEmbedSchema, renderEmbedsSchema } from "@repo/shared/wire";
import type { RenderEmbed } from "@repo/shared/wire";
import { z } from "zod";

const PREFIX = "wack:render-embeds:v1:";
const TTL_SECONDS = 24 * 60 * 60;

export type EmbedStore = Pick<RedisClient, "eval">;

const queued = z.object({ at: z.number(), embed: renderEmbedSchema });

const QUEUE_SCRIPT = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 and redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[3]) then
  return 0
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
`;

/** False when the reply already holds Discord's maximum of ten embeds. */
export async function queueEmbed(
  redis: EmbedStore,
  dispatchId: string,
  key: string,
  embed: RenderEmbed,
): Promise<boolean> {
  const value = JSON.stringify({ at: Date.now(), embed: renderEmbedSchema.parse(embed) });
  const added = await redis.eval(
    QUEUE_SCRIPT,
    [PREFIX + dispatchId],
    [key, value, MAX_EMBEDS, TTL_SECONDS],
  );
  return added === 1;
}

/**
 * The reply's embeds in the order they were queued. Later embeds are dropped
 * if together they would pass Discord's character budget.
 */
export async function deliveryEmbeds(
  redis: EmbedStore,
  dispatchId: string,
): Promise<RenderEmbed[] | undefined> {
  const raw = await redis.eval("return redis.call('HVALS', KEYS[1])", [PREFIX + dispatchId], []);
  const entries = z.array(z.unknown()).catch([]).parse(raw);
  const embeds = entries
    .flatMap((entry) => {
      const parsed = queued.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    .toSorted((a, b) => a.at - b.at)
    .map((entry) => entry.embed);
  while (embeds.length > 0 && !renderEmbedsSchema.safeParse(embeds).success) embeds.pop();
  return embeds.length === 0 ? undefined : embeds;
}
