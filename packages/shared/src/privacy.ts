/**
 * Members can opt out of future uploads outside Discord. Existing public
 * posts stay online until someone removes them.
 *
 * Redis stores only opt-outs. Atomic set operations preserve each member's
 * choice when two bot instances overlap during a Sandbox rotation.
 */

import type { RedisClient } from "./redis/client.ts";

const OPTED_OUT_KEY = "wack:privacy:opted-out:v1";

/** Check this preference before each upload so changes take effect immediately. */
export async function isOptedOut(
  redis: Pick<RedisClient, "sismember">,
  userId: string,
): Promise<boolean> {
  return (await redis.sismember(OPTED_OUT_KEY, userId)) === 1;
}

/** Block future uploads. Repeated requests leave the same preference in place. */
export async function optOut(redis: RedisClient, userId: string): Promise<void> {
  await redis.sadd(OPTED_OUT_KEY, userId);
}

/** Restore the default publishing preference for future posts. */
export async function optIn(redis: RedisClient, userId: string): Promise<void> {
  await redis.srem(OPTED_OUT_KEY, userId);
}
