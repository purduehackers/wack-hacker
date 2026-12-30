/** @fileoverview Only the public Commit Overflow forum can publish to the portfolio service. */

import { readSaveGrant } from "@wack/commit-overflow/index.ts";
import { includesChannel } from "@wack/discord/ids.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "@wack/discord/index.ts";
import { Result } from "better-result";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { z } from "zod";

import type { BotContext } from "./config.ts";
import type { AnyEventHandler } from "./framework/events.ts";
import type { Schedule } from "./framework/schedules.ts";
import { reminderSchedules } from "./integrations/commit-overflow-reminders.ts";
import { commitEvents, commitSchedule, type Bridge } from "./integrations/commit-overflow.ts";

const forum = DISCORD_IDS.channels.COMMIT_OVERFLOW;
const credential = z.string().trim().min(32);

type ForumSettings = Pick<BotContext["config"], "DISCORD_CHANNEL_IDS" | "ORGANIZER_CHANNEL_IDS">;
interface Registration {
  events: AnyEventHandler[];
  schedules: Schedule[];
}

/** The provider must use a separate signing key from Discord and Redis. */
export function commitCredential(
  config: Pick<BotContext["config"], "DISCORD_BOT_TOKEN" | "REDIS_URL">,
  candidate = process.env.COMMIT_OVERFLOW_SECRET,
) {
  return credential
    .refine(
      (key) =>
        key !== config.DISCORD_BOT_TOKEN &&
        key !== config.REDIS_URL &&
        key !== process.env.AGENT_INGRESS_SECRET,
    )
    .safeParse(candidate).data;
}

/** A slash command reader credential alone cannot enroll anyone or publish a forum post. */
export function commitEnabled(config: ForumSettings, secret: string | undefined) {
  return (
    includesChannel(config.DISCORD_CHANNEL_IDS, forum) &&
    !config.ORGANIZER_CHANNEL_IDS.includes(forum) &&
    credential.safeParse(secret).success
  );
}

/** Recheck the audience before any upload even when Discord changed during a long history read. */
export async function publicForum(client: BotContext["client"]) {
  const check = await Result.tryPromise(async () => {
    const channel = await client.channels.fetch(forum, { force: true });
    if (
      channel?.id !== forum ||
      channel.type !== ChannelType.GuildForum ||
      channel.guildId !== DISCORD_GUILD_ID
    )
      return false;
    const everyone = await channel.guild.roles.fetch(DISCORD_GUILD_ID, { force: true });
    return !!everyone && channel.permissionsFor(everyone).has(PermissionFlagsBits.ViewChannel);
  });
  return Result.isOk(check) && check.value;
}

/** All schedules and events use the same publication and lease checks. */
export function commitOverflow(context: BotContext): Registration {
  const { config, redis } = context;
  const secret = commitCredential(config);
  if (!secret || !commitEnabled(config, secret)) return { events: [], schedules: [] };
  const bridge: Bridge = {
    secret,
    active: async () => commitEnabled(config, secret) && (await context.renew()),
    publishable: () => publicForum(context.client),
    grant: (message) => readSaveGrant(redis, message),
  };
  return {
    events: commitEvents(bridge),
    schedules: [commitSchedule(bridge), ...reminderSchedules(bridge, redis)],
  };
}
