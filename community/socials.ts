/** @fileoverview Each destination has its own feed baseline and queue. */

import { z } from "zod";

import { DISCORD_IDS } from "../shared/core/discord/constants.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import type { CommunityContext } from "./config.ts";
import type { Schedule } from "./framework/schedules.ts";
import type { SocialTarget } from "./integrations/socials/deliver.ts";
import { instagramToken } from "./integrations/socials/sources/instagram.ts";
import { socialsSchedules } from "./schedules/socials.ts";

const credentials = z.object({
  INSTAGRAM_USER_ID: z.string().regex(/^\d{1,32}$/u),
  INSTAGRAM_ACCESS_TOKEN: instagramToken,
});

/** Only the installation serving the announcement channel owns its feeds. */
export function socials(context: CommunityContext): Schedule[] {
  const { config } = context;
  const channelId = DISCORD_IDS.channels.SOCIALS;
  if (
    !includesChannel(config.DISCORD_CHANNEL_IDS, channelId) ||
    config.ORGANIZER_CHANNEL_IDS.includes(channelId)
  )
    return [];
  const target: SocialTarget = { channelId, botId: config.DISCORD_BOT_CLIENT_ID };
  const settings = credentials.safeParse(process.env).data;
  const current = () => context.client.user.id === target.botId;
  return socialsSchedules(
    context.redis,
    target,
    current,
    settings && {
      accountId: settings.INSTAGRAM_USER_ID,
      token: settings.INSTAGRAM_ACCESS_TOKEN,
      allowRefresh: true,
    },
  );
}
