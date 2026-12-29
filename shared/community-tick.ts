/** @fileoverview Eve sends a clock signal. The elected gateway alone selects and executes work. */
import { createHash } from "node:crypto";

import { z } from "zod";

import { discordId, policySettings } from "./policy.ts";

export const communityTick = z.strictObject({
  bot: discordId,
  revision: z.hash("sha256"),
  at: z.int().nonnegative().multipleOf(60_000),
});
export type CommunityTick = z.output<typeof communityTick>;
const clock = policySettings.safeExtend({
  DISCORD_BOT_CLIENT_ID: discordId,
  WACK_GATEWAY_ENABLED: z.literal("1"),
});

/** Reject stale service bindings during a change to the bot, audience or enabled workflows. */
export function tickScope() {
  const allowed = clock.safeParse(process.env).data;
  const selectors = [
    process.env.WACK_CONVERSATION,
    process.env.WACK_HACK_NIGHT_CHANNEL_ID,
    process.env.WACK_HACK_NIGHT_PING_ROLE_ID,
    process.env.WACK_HACK_NIGHT_GUILD_SYNC,
    process.env.WACK_RSVP_EVENT_IDS,
    process.env.BADGES_CHANNEL_ID,
    process.env.WACK_SOCIALS_CHANNEL_ID,
    process.env.WACK_SOCIALS_CROSSPOST,
    process.env.WACK_INSTAGRAM_USER_ID,
    process.env.WACK_INSTAGRAM_REFRESH,
  ];
  const revision = createHash("sha256")
    .update(JSON.stringify([allowed, selectors]))
    .digest("hex");
  return allowed && { bot: allowed.DISCORD_BOT_CLIENT_ID, revision };
}

/** Use the same Redis hash tag as the gateway. Do not include user or provider arguments. */
export function tickKey(tick: CommunityTick) {
  return "{wack:" + tick.bot + "}:community:" + tick.revision + ":" + tick.at;
}

/** Floor in UTC. Community jobs use the local wall clock for execution and duplicate checks. */
export function minute(now: number) {
  return now - (now % 60_000);
}
