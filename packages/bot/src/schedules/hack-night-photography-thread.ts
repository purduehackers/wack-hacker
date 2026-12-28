/** @fileoverview Open the Friday photo thread and save its date until an organizer links a CMS event. */

import { DISCORD_IDS } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import { MessageType, ThreadAutoArchiveDuration } from "discord.js";

import type { Schedule } from "../framework/schedules.ts";
import { HACK_NIGHT_THREAD_PREFIX, hackNightDrop } from "../integrations/image-drop.ts";
import type { ImageDropStore } from "../integrations/image-drop.ts";
import { calendarDate } from "../utils/dates.ts";
import { hackNightChannel } from "./hack-night-channel.ts";

const ANNOUNCEMENTS = [
  "Happy Hack Night! :D",
  "Welcome to Hack Night! :D",
  "Hack Night is here! :D",
  "It's Hack Night! :D",
  "Hack Night is starting! :D",
  "Let's get hacking! :D",
  "Time to hack! :D",
  "Hack Night is live! :D",
  "Hack Night is a go! :D",
] as const;

/** The thread only needs to outlive the event. */
const THREAD_ARCHIVE_DURATION = ThreadAutoArchiveDuration.OneDay;

/** Enough to find the pin notice without scanning the channel. */
const PIN_NOTICE_LOOKBACK = 5;

/** `MM/DD`, matching the established thread naming so archives stay consistent. */
function threadDateLabel(date: Date): string {
  const { month, day } = calendarDate(date);
  return `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}

/** Pin the announcement and ping subscribers inside the new thread. */
export function hackNightPhotographyThread(deps: { readonly drops: ImageDropStore }) {
  return {
    name: "hack-night-photography-thread",
    cron: "0 20 * * 5",
    run: async ({ client }) => {
      const fetched = await hackNightChannel(client);
      if (Result.isError(fetched)) return Result.err(fetched.error);
      const channel = fetched.value;
      const outcome = await Result.tryPromise({
        try: async () => {
          const greeting = ANNOUNCEMENTS[Math.floor(Math.random() * ANNOUNCEMENTS.length)];
          const announcement = await channel.send(
            `${greeting} \u{1F389}\n\nShare your pictures from the night in this thread!`,
          );
          await announcement.pin();

          // Find the pin notice by type, never by recency.
          const recent = await channel.messages.fetch({ limit: PIN_NOTICE_LOOKBACK });
          const notice = recent.find(
            (candidate) =>
              candidate.type === MessageType.ChannelPinnedMessage &&
              candidate.id !== announcement.id,
          );
          if (notice !== undefined) await notice.delete();

          const today = new Date();
          const thread = await announcement.startThread({
            name: `${HACK_NIGHT_THREAD_PREFIX} - ${threadDateLabel(today)}`,
            autoArchiveDuration: THREAD_ARCHIVE_DURATION,
          });

          await thread.send(`(<@&${DISCORD_IDS.roles.HACK_NIGHT_PING}>)`);

          return deps.drops.set(thread.id, hackNightDrop(today));
        },
        catch: (cause) =>
          new Transient({
            operation: "open hack night",
            detail: messageOf(cause),
          }),
      });
      return Result.flatten(outcome);
    },
  } satisfies Schedule;
}
