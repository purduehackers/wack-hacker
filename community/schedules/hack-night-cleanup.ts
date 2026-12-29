/** @fileoverview Close only the photo thread from this week's pinned invitation, including after a restart. */

import { Result } from "better-result";
import {
  ChannelType,
  type AnyThreadChannel,
  type Client,
  type TextChannel,
  type User,
} from "discord.js";

import { messageOf, Transient } from "../../shared/core/errors.ts";
import type { Schedule } from "../framework/schedules.ts";
import type { HackNightSettings } from "../hack.ts";
import { rankPhotographers, type CmsClient, type DropImage } from "../integrations/cms.ts";
import {
  generateEventSlug,
  hackNightDrop,
  resolveDrop,
  type ImageDropStore,
} from "../integrations/image-drop.ts";
import { fridayOfWeek } from "../utils/dates.ts";
import {
  hackNightChannel,
  hackNightWrite,
  photoThreadName,
  scheduledRoom,
} from "./hack-night-channel.ts";

const LEADERBOARD_SIZE = 5;

interface Announcement {
  readonly author: Pick<User, "id">;
  readonly createdAt: Date;
  readonly thread: Pick<AnyThreadChannel, "name" | "ownerId"> | null;
}

/** Require Friday's date on both the invitation and the thread. */
export function isPhotoAnnouncement(
  message: Announcement,
  botId: string,
  batchId: string,
): boolean {
  return (
    message.author.id === botId &&
    message.thread?.ownerId === botId &&
    message.thread.name === photoThreadName(message.createdAt) &&
    generateEventSlug(message.createdAt) === batchId
  );
}

function leaderboard(images: readonly DropImage[]) {
  const rows = rankPhotographers(images)
    .filter((entry) => /^[1-9]\d{16,19}$/u.test(entry.userId))
    .slice(0, LEADERBOARD_SIZE)
    .map((entry, index) => `${index + 1}. <@${entry.userId}> — ${entry.count} photos`);
  const thanks = `Thanks for coming to Hack Night! ${images.length} photos were taken.`;
  return [
    thanks,
    ...(rows.length ? ["**Top Photographers:**", ...rows] : []),
    "Happy hacking, and see you next time! :D",
  ].join("\n");
}

/** Discord drops archived threads from the local cache. Resolve a pin's own thread by ID. */
async function findThread(client: Client<true>, channel: TextChannel, batchId: string) {
  const failure = (cause: unknown) =>
    new Transient({ operation: "find photo thread", detail: messageOf(cause) });
  const pins = await Result.tryPromise({
    try: () => channel.messages.fetchPins({ limit: 50, cache: false }),
    catch: failure,
  });
  if (Result.isError(pins)) return Result.err(pins.error);
  for (const { message } of pins.value.items) {
    if (
      !message.hasThread ||
      message.author.id !== client.user.id ||
      message.channelId !== channel.id ||
      generateEventSlug(message.createdAt) !== batchId
    )
      continue;
    const lookup = await Result.tryPromise({
      try: () => client.channels.fetch(message.id, { force: true }),
      catch: failure,
    });
    if (Result.isError(lookup)) return Result.err(lookup.error);
    const thread = lookup.value;
    if (
      thread?.type === ChannelType.PublicThread &&
      thread.id === message.id &&
      thread.guildId === channel.guildId &&
      thread.parentId === channel.id &&
      isPhotoAnnouncement(
        { author: message.author, createdAt: message.createdAt, thread },
        client.user.id,
        batchId,
      )
    )
      return Result.ok(thread);
  }
  return Result.ok(undefined);
}

/** Thank contributors and retire the thread before the next Hack Night. */
export function hackNightCleanup(
  deps: HackNightSettings & {
    readonly drops: ImageDropStore;
    readonly cms?: Pick<CmsClient, "listImages"> | undefined;
  },
) {
  return {
    name: "hack-night-cleanup",
    cron: "0 18 * * 0",
    run: ({ client, renew }) =>
      Result.gen(async function* () {
        const room = scheduledRoom(deps, renew);
        const channel = yield* Result.await(hackNightChannel(client, room));
        const friday = hackNightDrop(fridayOfWeek(new Date()));
        const thread = yield* Result.await(findThread(client, channel, friday.batchId));
        if (!thread || (thread.locked && thread.archived)) return Result.ok(undefined);
        if (deps.archive && deps.cms) {
          const drop = await resolveDrop(deps.drops, thread.id, friday);
          if (drop.batchId !== friday.batchId || drop.source !== friday.source)
            return Result.err(
              new Transient({ operation: "close hack night", detail: "Unexpected photo batch" }),
            );
          const images = yield* Result.await(deps.cms.listImages(drop));
          if (images.length)
            yield* Result.await(
              hackNightWrite(room, "send photo leaderboard", () =>
                channel.send({
                  content: leaderboard(images),
                  allowedMentions: { parse: [] },
                  nonce: "s-" + friday.batchId,
                  enforceNonce: true,
                }),
              ),
            );
        }
        yield* Result.await(
          hackNightWrite(room, "close photo thread", () =>
            thread.edit({ archived: true, locked: true }),
          ),
        );
        return Result.ok(undefined);
      }),
  } satisfies Schedule;
}
