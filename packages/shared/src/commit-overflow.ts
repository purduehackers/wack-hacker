/**
 * Commit Overflow posts that Wack Hacker saved on a member's behalf.
 *
 * A Commit Overflow update is published when its author, or an organizer,
 * reacts with the marker. The agent can also save a post for someone who asks
 * it to. It records who asked here, then reacts as the bot. The bot's own
 * marker counts only while this grant exists for that exact message, thread
 * and owner, so a bot reaction alone can never publish anyone's post.
 *
 * Grants outlive the season because the site reconciles whole threads: if a
 * grant expired, the next sync would drop a post the owner had asked to keep.
 */

import { z } from "zod";

const PREFIX = "wack:commit-overflow:saved:v1:";
const TTL_SECONDS = 400 * 24 * 60 * 60;
const snowflake = z.string().regex(/^\d{15,22}$/);

export const saveGrantSchema = z.strictObject({
  /** Discord user who asked the agent to save the post. */
  by: snowflake,
  /** Thread owner and post author. */
  owner: snowflake,
  thread: snowflake,
  at: z.int().positive(),
});
export type SaveGrant = z.output<typeof saveGrantSchema>;

/** The three Redis commands grants use. `RedisClient` satisfies it. */
export interface GrantStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, options: { readonly ex: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

const keyFor = (message: string) => PREFIX + message;

export async function grantSave(redis: GrantStore, message: string, grant: SaveGrant) {
  await redis.set(keyFor(message), saveGrantSchema.parse(grant), { ex: TTL_SECONDS });
}

/** Malformed values read as absent, so they cannot authorize a marker. */
export async function readSaveGrant(
  redis: GrantStore,
  message: string,
): Promise<SaveGrant | undefined> {
  const parsed = saveGrantSchema.safeParse(await redis.get(keyFor(message)));
  return parsed.success ? parsed.data : undefined;
}

export async function revokeSave(redis: GrantStore, message: string) {
  await redis.del(keyFor(message));
}

/**
 * Daily Commit Overflow reminders default on. The set stores only the people
 * who turned them off, matching the publishing opt-out.
 */
const REMINDERS_OFF_KEY = "wack:commit-overflow:reminders-off:v1";

export interface ReminderStore {
  sismember(key: string, member: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
}

export async function remindersEnabled(redis: Pick<ReminderStore, "sismember">, userId: string) {
  return (await redis.sismember(REMINDERS_OFF_KEY, userId)) !== 1;
}

export async function setReminders(redis: ReminderStore, userId: string, enabled: boolean) {
  if (enabled) await redis.srem(REMINDERS_OFF_KEY, userId);
  else await redis.sadd(REMINDERS_OFF_KEY, userId);
}
