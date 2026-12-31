/** @fileoverview The bot schedules jobs locally and binds each minute to its current configuration. */

import { createHash } from "node:crypto";

import { discordId } from "@wack/discord/ids.ts";
import { z } from "zod";

import { settings } from "./settings.ts";

export const botTick = z.strictObject({
  bot: discordId,
  revision: z.hash("sha256"),
  at: z.int().nonnegative().multipleOf(60_000),
});
export type BotTick = z.output<typeof botTick>;

/** A pending job loses permission when the audience or enabled workflows change. */
export function tickScope() {
  const config = settings.safeParse(process.env).data;
  const selectors = [
    config?.DISCORD_CHANNEL_IDS,
    config?.ORGANIZER_CHANNEL_IDS,
    config?.WELCOME_ENABLED,
    process.env.BADGES_CHANNEL_ID,
    process.env.INSTAGRAM_USER_ID,
  ];
  const revision = createHash("sha256").update(JSON.stringify(selectors)).digest("hex");
  return config && { bot: config.DISCORD_BOT_CLIENT_ID, revision };
}

/** Floor in UTC. Jobs use the local wall clock for execution and duplicate checks. */
export function minute(now: number) {
  return now - (now % 60_000);
}
