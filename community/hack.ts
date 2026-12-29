/** @fileoverview Route Discord, CMS and reminder work to the explicitly assigned Hack Night room. */

import { Result } from "better-result";
import { ChannelType, PermissionFlagsBits } from "discord.js";

import { DISCORD_IDS } from "../shared/core/discord/constants.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { guildId, organizerAudience } from "../shared/discord-members.ts";
import type { CommunityContext } from "./config.ts";
import { imageDropRemoval, imageDropUploads } from "./events/image-drops.ts";
import { rsvpReminder } from "./events/rsvp-reminder.ts";
import { modes } from "./features.ts";
import type { AnyEventHandler } from "./framework/events.ts";
import type { Schedule } from "./framework/schedules.ts";
import { createCmsClient } from "./integrations/cms.ts";
import { createImageDropStore } from "./integrations/image-drop.ts";
import { hackNightCleanup } from "./schedules/hack-night-cleanup.ts";
import { hackNightCountdown } from "./schedules/hack-night-countdown.ts";
import { hackNightPhotographyThread } from "./schedules/hack-night-photography-thread.ts";
import { websiteEventSync } from "./schedules/website-event-sync.ts";
import { channelIds, channelPolicy, discordId, organizerDestination } from "./settings.ts";

export interface HackNightSettings {
  readonly channelId: string;
  readonly restricted: boolean;
  readonly pingRoleId: string | undefined;
  readonly sync: boolean;
  readonly rsvpEventIds: readonly string[];
  readonly archive: boolean;
  readonly renew: () => Promise<boolean>;
  readonly canArchive: () => Promise<boolean>;
}

/** A private rehearsal must stop if the room later becomes visible to other people. */
async function audience(context: CommunityContext, id: string, restricted: boolean) {
  const evaluated = await Result.tryPromise(async () => {
    const room = await context.client.channels.fetch(id, { force: true });
    if (room?.id !== id || room.type !== ChannelType.GuildText || room.guildId !== guildId)
      return false;
    const roles = await room.guild.roles.fetch();
    if (!restricted)
      return room.permissionsFor(room.guild.roles.everyone).has(PermissionFlagsBits.ViewChannel);
    const entries = room.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
      id,
      type,
      allow: allow.bitfield,
      deny: deny.bitfield,
    }));
    return organizerAudience(
      entries,
      roles.map((entry) => ({
        id: entry.id,
        permissions: entry.permissions.bitfield,
        ...(entry.tags?.botId && { tags: { bot_id: entry.tags.botId } }),
      })),
      context.client.user.id,
      id,
      context.config.DISCORD_BOT_CLIENT_ID,
    );
  });
  return evaluated.unwrapOr(false);
}

function assigned(config: CommunityContext["config"], channelId: string) {
  if (!includesChannel(config.DISCORD_CHANNEL_IDS, channelId)) return false;
  const restricted = config.ORGANIZER_CHANNEL_IDS.includes(channelId);
  const policy = channelPolicy(channelId, config);
  return (
    policy.capabilities.includes("public.create") &&
    (!restricted ||
      (organizerDestination(channelId, config) &&
        policy.capabilities.includes("organization.write"))) &&
    modes(config.COMMUNITY_CHANNEL_MODES, channelId).threading === "live"
  );
}

/** The guild calendar needs its own owner. A channel approval alone cannot authorize guild writes. */
export function hackNightSettings(context: CommunityContext): HackNightSettings | undefined {
  const { config } = context;
  return discordId
    .refine((id) => assigned(config, id))
    .transform((channelId) => {
      const restricted = config.ORGANIZER_CHANNEL_IDS.includes(channelId);
      const archive = !restricted && !!process.env.PAYLOAD_CMS_API_KEY?.trim();
      const ping = discordId.safeParse(
        process.env.WACK_HACK_NIGHT_PING_ROLE_ID ?? DISCORD_IDS.roles.HACK_NIGHT_PING,
      ).data;
      const renew = async () => {
        if (context.client.user.id !== config.DISCORD_BOT_CLIENT_ID) return false;
        return (await audience(context, channelId, restricted)) && context.renew();
      };
      return {
        channelId,
        restricted,
        pingRoleId: !restricted && ping !== guildId ? ping : undefined,
        sync:
          !restricted &&
          (process.env.WACK_HACK_NIGHT_GUILD_SYNC === "1" ||
            (process.env.WACK_HACK_NIGHT_GUILD_SYNC === undefined &&
              channelId === DISCORD_IDS.channels.HACK_NIGHT)),
        rsvpEventIds: channelIds.safeParse(process.env.WACK_RSVP_EVENT_IDS).data ?? [],
        archive,
        renew,
        canArchive: async () => archive && renew(),
      };
    })
    .safeParse(process.env.WACK_HACK_NIGHT_CHANNEL_ID ?? DISCORD_IDS.channels.HACK_NIGHT).data;
}

/** A private room can rehearse the schedules without publishing photos or messaging subscribers. */
export function hackNight(context: CommunityContext) {
  const settings = hackNightSettings(context);
  const events: AnyEventHandler[] = [];
  const schedules: Schedule[] = [];
  if (!settings) return { events, schedules };

  const { redis, reporter } = context;
  const drops = createImageDropStore(redis);
  const apiKey = process.env.PAYLOAD_CMS_API_KEY?.trim() ?? "";
  const cms = createCmsClient({ apiKey, renew: settings.renew });
  schedules.push(
    hackNightPhotographyThread({ ...settings, drops }),
    hackNightCountdown(settings),
    hackNightCleanup({ ...settings, drops, cms }),
  );
  if (apiKey && settings.sync) schedules.push(websiteEventSync({ ...settings, cms, redis }));
  if (settings.sync || settings.rsvpEventIds.length)
    events.push(rsvpReminder({ ...settings, cms, reporter, redis }));
  if (settings.archive) {
    const media = createCmsClient({ apiKey, renew: settings.canArchive });
    events.push(
      imageDropUploads({ ...settings, cms: media, drops, redis, reporter }),
      imageDropRemoval({ ...settings, cms: media, drops }),
    );
  }
  return { events, schedules };
}
