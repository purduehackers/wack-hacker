/**
 * @fileoverview Organizers open a photo thread for a CMS event with /image-drop.
 * Check the slug before posting. Record the thread ID so the upload handler can find the event.
 */

import { UserRole, roleAtLeast } from "@repo/shared/discord";
import { Forbidden, messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";
import {
  ChannelType,
  MessageFlags,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
} from "discord.js";
import type { ChatInputCommandInteraction, NewsChannel, TextChannel } from "discord.js";

import type { SlashCommand } from "../framework/commands.ts";
import { isEventSlug, isPermissionDenied, MediaSource } from "../integrations/cms.ts";
import type { CmsClient, CmsEvent } from "../integrations/cms.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import type { ImageDropStore } from "../integrations/image-drop.ts";
import { roleOf } from "../utils/roles.ts";
import { EVENT_OPTION, eventAutocomplete } from "./event-autocomplete.ts";

export type ImageDropError = Forbidden | Transient | UpstreamError;

/** Discord's cap on a thread name. */
const THREAD_NAME_LIMIT = 100;
const THREAD_NAME_PREFIX = "Image Drop — ";

/** The thread only needs to outlive the stragglers still posting photos. */
const THREAD_ARCHIVE_DURATION = ThreadAutoArchiveDuration.OneWeek;

export const builder = new SlashCommandBuilder();
builder
  .setName("image-drop")
  .setDescription("Open a thread whose images are filed to a CMS event (organizers only)")
  .addStringOption((opt) =>
    opt
      .setName(EVENT_OPTION)
      .setDescription("The event's slug in the CMS (e.g. sound-galaxy-workshop)")
      .setRequired(true)
      .setMaxLength(THREAD_NAME_LIMIT)
      // Autocomplete rather than fixed choices: the suggestions come from a
      // cache that can be a few minutes behind, and an event created moments
      // ago has to remain typeable.
      .setAutocomplete(true),
  );

function threadNameFor(event: CmsEvent): string {
  const room = THREAD_NAME_LIMIT - THREAD_NAME_PREFIX.length;
  return `${THREAD_NAME_PREFIX}${event.name.slice(0, room)}`;
}

async function openDrop(
  channel: TextChannel | NewsChannel,
  drops: ImageDropStore,
  event: CmsEvent,
): Promise<Result<string, ImageDropError>> {
  const opened = await Result.tryPromise({
    try: async () => {
      const announcement = await channel.send(
        `\u{1F4F8} **Image drop: ${event.name}**\n\n` +
          "Post your photos in this thread and I'll add them to the event. " +
          "React ❌ on your own post to take one back out.",
      );

      const thread = await announcement.startThread({
        name: threadNameFor(event),
        autoArchiveDuration: THREAD_ARCHIVE_DURATION,
      });

      return { announcement, thread };
    },
    catch: (cause) => new Transient({ operation: "open image drop", detail: messageOf(cause) }),
  });
  if (Result.isError(opened)) return opened;

  const { announcement, thread } = opened.value;
  const stored = await drops.set(thread.id, {
    batchId: event.slug,
    source: MediaSource.Drop,
    label: event.name,
    event,
  });
  if (Result.isError(stored)) {
    // An untracked thread would silently ignore uploads. Attempt both deletions even if one fails.
    await Result.tryPromise(() => thread.delete());
    await Result.tryPromise(() => announcement.delete());
    return stored;
  }
  return Result.ok(
    `Image drop open in <#${thread.id}> — uploads are filed to **${event.name}** (\`${event.slug}\`).`,
  );
}

async function run(
  interaction: ChatInputCommandInteraction,
  deps: { readonly cms: CmsClient; readonly drops: ImageDropStore },
): Promise<Result<string, ImageDropError>> {
  // Live roles from the interaction, never a cached snapshot.
  const role = roleOf(interaction);
  if (!roleAtLeast(role, UserRole.Organizer)) {
    return Result.err(
      new Forbidden({ required: UserRole.Organizer, actual: role, subject: "/image-drop" }),
    );
  }

  const slug = interaction.options.getString(EVENT_OPTION, true).trim().toLowerCase();
  // Give the organizer a specific correction for each invalid input.
  if (!isEventSlug(slug)) {
    return Result.ok(
      `\`${slug}\` is not an event slug. Slugs are lowercase, like \`sound-galaxy-workshop\`.`,
    );
  }

  // A forum post is already a thread. Discord rejects nested threads.
  const { channel } = interaction;
  if (channel?.type !== ChannelType.GuildText && channel?.type !== ChannelType.GuildAnnouncement) {
    return Result.ok("Run this in a regular text channel — a drop thread cannot live in a thread.");
  }

  const found = await deps.cms.findEventBySlug(slug);
  if (Result.isError(found)) {
    if (!isPermissionDenied(found.error)) return found;
    return Result.ok(
      "The CMS will not let me read events. The bot's service account needs the `viewer` role " +
        "before a drop can be linked to one.",
    );
  }
  if (found.value === undefined) {
    return Result.ok(
      `No CMS event has the slug \`${slug}\`. Check the event's **slug** field in the CMS admin.`,
    );
  }

  return openDrop(channel, deps.drops, found.value);
}

/** Open a public drop for an organizer and keep setup feedback private. */
export function imageDropCommand(deps: {
  readonly cms: CmsClient;
  readonly drops: ImageDropStore;
  readonly directory: EventDirectory;
}) {
  return {
    builder,
    autocomplete: eventAutocomplete(deps.directory),
    execute: async (interaction) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const outcome = await run(interaction, deps);
      if (Result.isError(outcome)) return Result.err(outcome.error);

      await interaction.editReply(outcome.value);
      return Result.ok(undefined);
    },
  } satisfies SlashCommand;
}
