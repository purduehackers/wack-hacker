/** @fileoverview Each destination has its own feed baseline and queue. */

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { includesChannel } from "@wack/discord/ids.ts";
import { z } from "zod";

import type { BotContext } from "./config.ts";
import type { Schedule } from "./framework/schedules.ts";
import type { SocialTarget } from "./integrations/socials/deliver.ts";
import { instagramToken } from "./integrations/socials/sources/instagram.ts";
import { socialsSchedules } from "./schedules/socials.ts";

const credentials = z.object({
  INSTAGRAM_USER_ID: z.string().regex(/^\d{1,32}$/u),
  INSTAGRAM_ACCESS_TOKEN: instagramToken,
});

/** Only the installation serving the announcement channel owns its feeds. */
export function socials(context: BotContext): Schedule[] {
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
