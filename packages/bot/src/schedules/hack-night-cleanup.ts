/** @fileoverview Close the photo thread on Sunday, even if nobody uploaded pictures. */

import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import type { AnyThreadChannel, User } from "discord.js";

import type { Schedule } from "../framework/schedules.ts";
import { rankPhotographers } from "../integrations/cms.ts";
import type { CmsClient, DropImage } from "../integrations/cms.ts";
import {
  generateEventSlug,
  HACK_NIGHT_THREAD_PREFIX,
  hackNightDrop,
  resolveDrop,
} from "../integrations/image-drop.ts";
import type { ImageDropStore } from "../integrations/image-drop.ts";
import { fridayOfWeek } from "../utils/dates.ts";
import { hackNightChannel } from "./hack-night-channel.ts";

/** Enough to find the thread-bearing announcement from the last event. */
const ANNOUNCEMENT_LOOKBACK = 10;

const LEADERBOARD_SIZE = 5;

interface Announcement {
  readonly author: Pick<User, "id">;
  readonly createdAt: Date;
  readonly thread: Pick<AnyThreadChannel, "name" | "ownerId"> | null;
}

/** Restrict cleanup to this Friday's announcement and a photo thread the bot owns. */
export function isPhotoAnnouncement(
  message: Announcement,
  botId: string,
  batchId: string,
): boolean {
  return (
    message.author.id === botId &&
    message.thread?.ownerId === botId &&
    message.thread.name.startsWith(HACK_NIGHT_THREAD_PREFIX) &&
    generateEventSlug(message.createdAt) === batchId
  );
}

function leaderboardRows(images: readonly DropImage[]) {
  return rankPhotographers(images)
    .slice(0, LEADERBOARD_SIZE)
    .map((entry, index) => `${index + 1}. <@${entry.userId}> — ${entry.count} photos`);
}

/** Thank contributors and retire the thread before the next Hack Night. */
export function hackNightCleanup(deps: {
  readonly drops: ImageDropStore;
  readonly cms: CmsClient;
}) {
  return {
    name: "hack-night-cleanup",
    cron: "0 18 * * 0",
    run: async ({ client }) => {
      const fetched = await hackNightChannel(client);
      if (Result.isError(fetched)) return Result.err(fetched.error);
      const channel = fetched.value;
      const outcome = await Result.tryPromise({
        try: async () => {
          const recent = await channel.messages.fetch({ limit: ANNOUNCEMENT_LOOKBACK });
          const friday = hackNightDrop(fridayOfWeek(new Date()));
          const thread = recent.find((message) =>
            isPhotoAnnouncement(message, client.user.id, friday.batchId),
          )?.thread;
          if (!thread) {
            console.info("no active hack night thread; nothing to clean up");
            return Result.ok(undefined);
          }

          // Prefer the organizer's CMS link. Fall back to Friday even if the event ran past midnight.
          const drop = await resolveDrop(deps.drops, thread.id, friday);

          const listed = await deps.cms.listImages(drop);
          if (Result.isError(listed)) return Result.err(listed.error);
          const images = listed.value;

          if (images.length > 0) {
            await channel.send(
              `Thanks for coming to Hack Night! ${images.length} photos were taken.`,
            );

            const rows = leaderboardRows(images);
            if (rows.length > 0) await channel.send(`**Top Photographers:**\n${rows.join("\n")}`);

            await channel.send("Happy hacking, and see you next time! :D");
          }

          await thread.setArchived(true);
          await thread.setLocked(true);
          return Result.ok(undefined);
        },
        catch: (cause) =>
          new Transient({ operation: "close hack night", detail: messageOf(cause) }),
      });
      return Result.flatten(outcome);
    },
  } satisfies Schedule;
}
