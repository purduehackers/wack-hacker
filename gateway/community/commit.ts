/** @fileoverview Only the public Commit Overflow forum can publish to the portfolio service. */
import { Result } from "better-result";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { z } from "zod";

import { modes } from "../features.ts";
import type { CommunityContext } from "./config.ts";
import { readSaveGrant } from "./core/commit-overflow.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "./core/discord/index.ts";
import { isOptedOut } from "./core/privacy.ts";
import type { AnyEventHandler } from "./framework/events.ts";
import type { Schedule } from "./framework/schedules.ts";
import { reminderCatchup, reminderSchedule } from "./integrations/commit-overflow-reminders.ts";
import { commitEvents, commitSchedule, type Bridge } from "./integrations/commit-overflow.ts";

const forum = DISCORD_IDS.channels.COMMIT_OVERFLOW;
const credential = z.string().trim().min(32);

type ForumSettings = Pick<
  CommunityContext["config"],
  "DISCORD_CHANNEL_IDS" | "ORGANIZER_CHANNEL_IDS" | "WACK_CONVERSATION"
>;
interface Registration {
  events: AnyEventHandler[];
  schedules: Schedule[];
}

/** The provider must use a separate signing key from Discord and the agent ingress. */
export function commitCredential(
  config: Pick<CommunityContext["config"], "DISCORD_BOT_TOKEN" | "AGENT_INGRESS_SECRET">,
  candidate = process.env.COMMIT_OVERFLOW_SECRET,
) {
  return credential
    .refine((key) => key !== config.DISCORD_BOT_TOKEN && key !== config.AGENT_INGRESS_SECRET)
    .safeParse(candidate).data;
}

/** A slash command reader credential alone cannot enroll anyone or publish a forum post. */
export function commitEnabled(config: ForumSettings, secret: string | undefined) {
  return (
    config.DISCORD_CHANNEL_IDS.includes(forum) &&
    !config.ORGANIZER_CHANNEL_IDS.includes(forum) &&
    modes(config.WACK_CONVERSATION, forum).social === "live" &&
    credential.safeParse(secret).success
  );
}

/** Recheck the audience before any upload even when Discord changed during a long history read. */
export async function publicForum(client: CommunityContext["client"]) {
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

/** All schedules and events use the same consent, publication and lease checks. */
export function commitOverflow(context: CommunityContext): Registration {
  const { config, redis } = context;
  const secret = commitCredential(config);
  if (!secret || !commitEnabled(config, secret)) return { events: [], schedules: [] };
  const bridge: Bridge = {
    secret,
    active: async () => commitEnabled(config, secret) && (await context.renew()),
    publishable: () => publicForum(context.client),
    optedOut: (owner) => isOptedOut(redis, owner),
    grant: (message) => readSaveGrant(redis, message),
  };
  return {
    events: commitEvents(bridge),
    schedules: [
      commitSchedule(bridge),
      reminderSchedule(bridge, redis),
      reminderCatchup(bridge, redis),
    ],
  };
}
