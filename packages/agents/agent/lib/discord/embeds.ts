/**
 * @fileoverview Only the bot renderer writes the final Discord message.
 * Tools queue embeds by call ID so a retry replaces its own card.
 */
import { InvalidInput, InvariantViolated, Transient, messageOf } from "@repo/shared/errors";
import { stored } from "@repo/shared/json";
import type { RedisClient } from "@repo/shared/redis";
import { MAX_EMBEDS, renderEmbedSchema, renderEmbedsSchema } from "@repo/shared/wire";
import type { RenderEmbed } from "@repo/shared/wire";
import { Result } from "better-result";
import { z } from "zod";

const PREFIX = "wack:render-embeds:v1:";
const TTL_SECONDS = 24 * 60 * 60;

export type EmbedStore = Pick<RedisClient, "eval">;

const queued = stored(z.object({ at: z.number(), embed: renderEmbedSchema }));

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
): Promise<Result<boolean, InvalidInput | Transient>> {
  const parsed = renderEmbedSchema.safeParse(embed);
  if (!parsed.success)
    return Result.err(
      new InvalidInput({
        subject: "Discord embed",
        issues: parsed.error.issues.map((issue) => issue.message),
      }),
    );
  const value = JSON.stringify({ at: Date.now(), embed: parsed.data });
  const added = await Result.tryPromise({
    try: () =>
      redis.eval(QUEUE_SCRIPT, [PREFIX + dispatchId], [key, value, MAX_EMBEDS, TTL_SECONDS]),
    catch: (cause) => new Transient({ operation: "queue reply embed", detail: messageOf(cause) }),
  });
  return added.map((flag) => flag === 1);
}

/** Keep the earliest cards that fit within Discord's character budget. */
export async function deliveryEmbeds(
  redis: EmbedStore,
  dispatchId: string,
): Promise<Result<RenderEmbed[] | undefined, Transient | InvariantViolated>> {
  const raw = await Result.tryPromise({
    try: () => redis.eval("return redis.call('HVALS', KEYS[1])", [PREFIX + dispatchId], []),
    catch: (cause) => new Transient({ operation: "read reply embeds", detail: messageOf(cause) }),
  });
  if (Result.isError(raw)) return Result.err(raw.error);
  if (!Array.isArray(raw.value))
    return Result.err(
      new InvariantViolated({
        invariant: "Redis HVALS returns an array",
        detail: dispatchId,
      }),
    );
  const embeds = raw.value
    .flatMap((entry) => {
      const parsed = queued.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    .toSorted((a, b) => a.at - b.at)
    .map((entry) => entry.embed);
  while (embeds.length > 0 && !renderEmbedsSchema.safeParse(embeds).success) embeds.pop();
  return Result.ok(embeds.length === 0 ? undefined : embeds);
}
