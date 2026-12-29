/** @fileoverview A Discord create has no idempotency key. Keep its reservation past the start time. */
import { Result } from "better-result";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";

export interface EventWriter {
  readonly redis: Pick<RedisClient, "set">;
  readonly renew: () => Promise<boolean>;
}

/** The scheduler's minute claim alone cannot protect a repeated occurrence on the next day. */
export async function reserveEventWrite(
  writer: EventWriter,
  effect: "publish" | "create" | "rsvp",
  id: string,
  start: number,
  now: number,
) {
  const operation = "reserve " + effect;
  const key = ["events", DISCORD_GUILD_ID, effect, id].join(":");
  const ttl = start - now + 86_400_000;
  const expired = new Transient({ operation, detail: "Stale event or writer" });
  if (!(start > now) || !Number.isSafeInteger(ttl) || !(await writer.renew()))
    return Result.err(expired);
  const reservation = await Result.tryPromise({
    try: () => writer.redis.set(key, "reserved", { nx: true, px: ttl }),
    catch: () => new Transient({ operation, detail: "Event store unavailable" }),
  });
  if (Result.isError(reservation)) return reservation;
  if (reservation.value !== "OK") return Result.ok(false);
  // No asynchronous work may intervene between this check and dispatch.
  if (!(await writer.renew())) return Result.err(expired);
  return Result.ok(true);
}
