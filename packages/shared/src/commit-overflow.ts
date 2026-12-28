/**
 * @fileoverview Commit Overflow save grants and reminder preferences.
 *
 * Authors and organizers can mark a post for publication. When the agent
 * acts for them, it records who asked before the bot adds its reaction.
 * The site counts that reaction only if the grant matches the message,
 * thread and owner.
 *
 * Grants outlive the season because the site checks whole threads again
 * at each sync. Early expiry would remove posts that members want to keep.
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

/** Record the request before the bot marks this message for publication. */
export async function grantSave(redis: GrantStore, message: string, grant: SaveGrant) {
  await redis.set(keyFor(message), saveGrantSchema.parse(grant), { ex: TTL_SECONDS });
}

/** Malformed values read as absent, so they cannot authorize a marker. */
export async function readSaveGrant(
  redis: GrantStore,
  message: string,
): Promise<SaveGrant | undefined> {
  return saveGrantSchema.safeParse(await redis.get(keyFor(message))).data;
}

/** Remove the grant so the site ignores the bot's marker on the next sync. */
export async function revokeSave(redis: GrantStore, message: string) {
  await redis.del(keyFor(message));
}

const REMINDERS_OFF_KEY = "wack:commit-overflow:reminders-off:v1";

export interface ReminderStore {
  sismember(key: string, member: string): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
}

/** Send daily reminders by default unless the member opts out. */
export async function remindersEnabled(redis: Pick<ReminderStore, "sismember">, userId: string) {
  return (await redis.sismember(REMINDERS_OFF_KEY, userId)) !== 1;
}

/** Store only opt-outs so members can restore the default by leaving the set. */
export async function setReminders(redis: ReminderStore, userId: string, enabled: boolean) {
  if (enabled) await redis.srem(REMINDERS_OFF_KEY, userId);
  else await redis.sadd(REMINDERS_OFF_KEY, userId);
}
