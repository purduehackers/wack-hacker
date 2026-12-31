import { z } from "zod";

import { wackDevverId } from "./constants.ts";
import { discordId, discordIds } from "./ids.ts";

export const stagingDenied = "You’re not on the staging whitelist. Use Wack Hacker instead.";

export const botAccess = z.object({
  DISCORD_BOT_CLIENT_ID: discordId,
  VERCEL_TARGET_ENV: z.string().optional(),
  STAGING_WHITELIST: z
    .string()
    .transform((raw) => discordIds.safeParse(raw).data ?? [])
    .optional(),
});

/** A missing or invalid list locks Devver even when the daemon lacks Vercel metadata.
 * @see ../../AGENTS.md#staging-access
 */
export function canUseBot(config: z.output<typeof botAccess>, user: string | null | undefined) {
  if (config.DISCORD_BOT_CLIENT_ID !== wackDevverId && config.VERCEL_TARGET_ENV !== "staging")
    return true;
  return !!user && !!config.STAGING_WHITELIST?.includes(user);
}
