/** @fileoverview Route Discord, CMS and reminder work to the explicitly assigned Hack Night room. */

import { Result } from "better-result";

import { DISCORD_IDS } from "../shared/core/discord/constants.ts";
import { Forbidden } from "../shared/core/errors.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import type { CommunityContext } from "./config.ts";
import { imageDropRemoval, imageDropUploads } from "./events/image-drops.ts";
import { rsvpReminder } from "./events/rsvp-reminder.ts";
import { permitted } from "./framework/events.ts";
import type { AnyEventHandler } from "./framework/events.ts";
import type { Schedule } from "./framework/schedules.ts";
import { createCmsClient } from "./integrations/cms.ts";
import { createImageDropStore } from "./integrations/image-drop.ts";
import { hackNightCleanup } from "./schedules/hack-night-cleanup.ts";
import { hackNightCountdown } from "./schedules/hack-night-countdown.ts";
import { hackNightPhotographyThread } from "./schedules/hack-night-photography-thread.ts";
import { websiteEventSync } from "./schedules/website-event-sync.ts";

export interface HackNightSettings {
  readonly channelId: string;
  readonly pingRoleId: string | undefined;
  readonly archive: boolean;
  readonly renew: () => Promise<boolean>;
  readonly canArchive: () => Promise<boolean>;
}

/** Only the client serving the Hack Night channel registers its jobs. */
export function hackNightSettings(context: CommunityContext): Result<HackNightSettings, Forbidden> {
  const { config, client } = context;
  const channelId = DISCORD_IDS.channels.HACK_NIGHT;
  if (
    !includesChannel(config.DISCORD_CHANNEL_IDS, channelId) ||
    config.ORGANIZER_CHANNEL_IDS.includes(channelId)
  )
    return Result.err(
      new Forbidden({
        subject: "Hack Night",
        required: "public channel",
        actual: "outside this installation",
      }),
    );
  const archive = !!process.env.PAYLOAD_CMS_API_KEY?.trim();
  const renew = async () => (await permitted(client, channelId, config)) && context.renew();
  return Result.ok({
    channelId,
    pingRoleId: DISCORD_IDS.roles.HACK_NIGHT_PING,
    archive,
    renew,
    canArchive: async () => archive && renew(),
  });
}

/** Register the guild calendar and photo jobs together with their Discord handlers. */
export function hackNight(context: CommunityContext) {
  const target = hackNightSettings(context);
  const events: AnyEventHandler[] = [];
  const schedules: Schedule[] = [];
  if (Result.isError(target)) return { events, schedules };
  const settings = target.value;

  const { redis, reporter } = context;
  const drops = createImageDropStore(redis);
  const apiKey = process.env.PAYLOAD_CMS_API_KEY?.trim() ?? "";
  const cms = createCmsClient({ apiKey, renew: settings.renew });
  schedules.push(
    hackNightPhotographyThread({ ...settings, drops }),
    hackNightCountdown(settings),
    hackNightCleanup({ ...settings, drops, cms }),
  );
  if (apiKey) schedules.push(websiteEventSync({ ...settings, cms, redis }));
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
