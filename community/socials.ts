/** @fileoverview Each destination has its own feed baseline and queue. */
import { Result } from "better-result";
import { z } from "zod";

import type { CommunityContext } from "./config.ts";
import { Forbidden } from "./core/errors.ts";
import { modes } from "./features.ts";
import type { Schedule } from "./framework/schedules.ts";
import type { SocialTarget } from "./integrations/socials/deliver.ts";
import { instagramToken } from "./integrations/socials/sources/instagram.ts";
import { socialsSchedules } from "./schedules/socials.ts";
import { channelPolicy, discordId, organizerDestination } from "./settings.ts";
import type { Settings } from "./settings.ts";

const credentials = z.object({
  WACK_INSTAGRAM_USER_ID: z.string().regex(/^\d{1,32}$/u),
  WACK_INSTAGRAM_ACCESS_TOKEN: instagramToken,
  WACK_INSTAGRAM_REFRESH: z.literal(["0", "1"]).optional(),
});

/** Crossposting requires a separate opt-in and a public announcement channel. */
export function socialTarget(
  config: Pick<
    Settings,
    | "DISCORD_BOT_CLIENT_ID"
    | "DISCORD_CHANNEL_IDS"
    | "ORGANIZER_CHANNEL_IDS"
    | "COMMUNITY_PERMISSIONS"
    | "COMMUNITY_CHANNEL_MODES"
  >,
  env: Record<string, string | undefined> = process.env,
): Result<SocialTarget, Forbidden> {
  const deny = () =>
    Result.err(
      new Forbidden({
        subject: "socials",
        required: "approved channel and audience",
        actual: "unverified",
      }),
    );
  const channelId = discordId.safeParse(env.WACK_SOCIALS_CHANNEL_ID).data;
  if (!channelId || !config.DISCORD_CHANNEL_IDS.includes(channelId)) return deny();
  const channel = channelPolicy(channelId, config);
  if (
    modes(config.COMMUNITY_CHANNEL_MODES, channelId).events !== "live" ||
    !channel.capabilities.includes("public.read") ||
    !channel.capabilities.includes("public.create")
  )
    return deny();
  const crosspost = env.WACK_SOCIALS_CROSSPOST === "1";
  if (
    crosspost
      ? config.ORGANIZER_CHANNEL_IDS.includes(channelId)
      : !organizerDestination(channelId, config)
  )
    return deny();
  return Result.ok({ channelId, crosspost, botId: config.DISCORD_BOT_CLIENT_ID });
}

/** The two public feeds operate without an Instagram credential. */
export function socials(context: CommunityContext): Schedule[] {
  const resolved = socialTarget(context.config);
  if (Result.isError(resolved)) return [];
  const target = resolved.value;
  const settings = credentials.safeParse(process.env).data;
  const current = () => {
    const active = socialTarget(context.config);
    return (
      Result.isOk(active) &&
      active.value.channelId === target.channelId &&
      active.value.crosspost === target.crosspost &&
      active.value.botId === target.botId
    );
  };
  return socialsSchedules(
    context.redis,
    target,
    current,
    settings && {
      accountId: settings.WACK_INSTAGRAM_USER_ID,
      token: settings.WACK_INSTAGRAM_ACCESS_TOKEN,
      allowRefresh: settings.WACK_INSTAGRAM_REFRESH === "1",
    },
  );
}
