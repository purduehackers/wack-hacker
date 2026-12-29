/**
 * Members can opt out of future uploads outside Discord. Existing public
 * posts stay online until someone removes them.
 *
 * Wack Devver has a separate Redis database. A missing record there cannot
 * establish that the member agreed to publication.
 */

import { wackHackerId } from "./discord/constants.ts";
import type { RedisClient } from "./redis/client.ts";

const OPTED_OUT_KEY = "wack:privacy:opted-out:v1";
const OPTED_IN_KEY = "wack:privacy:opted-in:v1";

/** Only the original live application uses the historical opt-out list by itself. */
export function explicitConsent() {
  return process.env.DISCORD_BOT_CLIENT_ID !== wackHackerId;
}

/** Check this preference before each upload so changes take effect immediately. */
export async function isOptedOut(
  redis: Pick<RedisClient, "sismember">,
  userId: string,
): Promise<boolean> {
  if (explicitConsent() && (await redis.sismember(OPTED_IN_KEY, userId)) !== 1) return true;
  return (await redis.sismember(OPTED_OUT_KEY, userId)) !== 0;
}

/** Install the veto first. An interrupted cleanup cannot accidentally restore consent. */
export async function optOut(redis: RedisClient, userId: string): Promise<void> {
  await redis.sadd(OPTED_OUT_KEY, userId);
  if (explicitConsent()) await redis.srem(OPTED_IN_KEY, userId);
}

/** Only an explicit request from the member can clear a prior opt-out. */
export async function optIn(redis: RedisClient, userId: string): Promise<void> {
  if (explicitConsent()) await redis.sadd(OPTED_IN_KEY, userId);
  await redis.srem(OPTED_OUT_KEY, userId);
}
