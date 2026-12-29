/** @fileoverview Open the Friday photo thread and save its date until an organizer links a CMS event. */

import { Result } from "better-result";
import {
  ChannelType,
  MessageType,
  ThreadAutoArchiveDuration,
  type Message,
  type TextChannel,
} from "discord.js";

import { Transient } from "../core/errors.ts";
import type { Schedule } from "../framework/schedules.ts";
import type { HackNightSettings } from "../hack.ts";
import { hackNightDrop, type ImageDropStore } from "../integrations/image-drop.ts";
import {
  hackNightChannel,
  hackNightWrite,
  photoThreadName,
  scheduledRoom,
} from "./hack-night-channel.ts";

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

/** Other organizers can pin a message at the same time. Skip any notice without an exact reference. */
async function removeNotice(
  settings: HackNightSettings,
  channel: TextChannel,
  announcement: Message<true>,
) {
  const recent = await Result.tryPromise(() =>
    channel.messages.fetch({ limit: PIN_NOTICE_LOOKBACK }),
  );
  if (Result.isError(recent)) return;
  const notice = recent.value.find(
    (candidate) =>
      candidate.type === MessageType.ChannelPinnedMessage &&
      candidate.author.id === announcement.author.id &&
      candidate.channelId === announcement.channelId &&
      candidate.reference?.messageId === announcement.id &&
      candidate.reference.channelId === announcement.channelId,
  );
  if (notice) await hackNightWrite(settings, "remove photo pin notice", () => notice.delete());
}

/** Store the batch before any subscriber can submit a photo through the ping. */
export function hackNightPhotographyThread(
  deps: HackNightSettings & { readonly drops: ImageDropStore },
) {
  return {
    name: "hack-night-photography-thread",
    cron: "0 20 * * 5",
    run: ({ client, renew }) =>
      Result.gen(async function* () {
        const room = scheduledRoom(deps, renew);
        const channel = yield* Result.await(hackNightChannel(client, room));
        const today = new Date();
        const batch = hackNightDrop(today);
        const greeting = ANNOUNCEMENTS[Math.floor(Math.random() * ANNOUNCEMENTS.length)];
        const announcement = yield* Result.await(
          hackNightWrite(room, "send photo invitation", () =>
            channel.send({
              content: deps.archive
                ? `${greeting} 🎉\n\nShare your pictures from the night in this thread!`
                : "Internal Hack Night rehearsal. Photos in this thread stay here. I won't upload them to the public gallery.",
              nonce: "p-" + batch.batchId,
              enforceNonce: true,
              allowedMentions: { parse: [] },
            }),
          ),
        );
        if (announcement.channelId !== channel.id || announcement.author.id !== client.user.id)
          return Result.err(
            new Transient({ operation: "open photo thread", detail: "Unexpected announcement" }),
          );
        yield* Result.await(hackNightWrite(room, "pin photo invitation", () => announcement.pin()));
        await removeNotice(room, channel, announcement);
        const thread = yield* Result.await(
          hackNightWrite(room, "open photo thread", () =>
            announcement.startThread({
              name: photoThreadName(today),
              autoArchiveDuration: THREAD_ARCHIVE_DURATION,
            }),
          ),
        );
        if (
          thread.type !== ChannelType.PublicThread ||
          thread.id !== announcement.id ||
          thread.guildId !== channel.guildId ||
          thread.parentId !== channel.id ||
          thread.ownerId !== client.user.id
        )
          return Result.err(
            new Transient({ operation: "open photo thread", detail: "Unexpected thread" }),
          );
        if (!deps.archive) return Result.ok(undefined);
        if (!(await room.renew()))
          return Result.err(
            new Transient({
              operation: "store photo batch",
              detail: "Gateway lost its writer lease.",
            }),
          );
        yield* Result.await(deps.drops.set(thread.id, batch));
        const role = deps.pingRoleId;
        if (role && role !== channel.guildId)
          yield* Result.await(
            hackNightWrite(room, "notify photo subscribers", () =>
              thread.send({
                content: `(<@&${role}>)`,
                allowedMentions: { parse: [], roles: [role] },
                nonce: "r-" + batch.batchId,
                enforceNonce: true,
              }),
            ),
          );
        return Result.ok(undefined);
      }),
  } satisfies Schedule;
}
