/** @fileoverview Private rehearsals stay in Discord. Only approved public drops enter the gallery. */
import { Result } from "better-result";
import {
  ChannelType,
  MessageFlags,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
} from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";

import { DISCORD_GUILD_ID, UserRole, roleAtLeast } from "../core/discord/index.ts";
import { Forbidden, Transient, UpstreamError } from "../core/errors.ts";
import type { SlashCommand } from "../framework/commands.ts";
import type { HackNightSettings } from "../hack.ts";
import { isEventSlug, isPermissionDenied, MediaSource } from "../integrations/cms.ts";
import type { CmsClient, CmsEvent } from "../integrations/cms.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import type { ImageDropStore } from "../integrations/image-drop.ts";
import { hackNightChannel, hackNightWrite } from "../schedules/hack-night-channel.ts";
import { roleOf } from "../utils/roles.ts";
import { EVENT_OPTION, eventAutocomplete } from "./event-autocomplete.ts";

export type ImageDropError = Forbidden | Transient | UpstreamError;

interface DropDependencies {
  readonly cms?: Pick<CmsClient, "findEventBySlug">;
  readonly drops: ImageDropStore;
  readonly directory: EventDirectory;
  readonly target: HackNightSettings;
}

const THREAD_NAME_LIMIT = 100;

export const builder = new SlashCommandBuilder();
builder
  .setName("image-drop")
  .setDescription("Open a photo thread in the configured Hack Night room (organizers only)")
  .addStringOption((opt) =>
    opt
      .setName(EVENT_OPTION)
      .setDescription("Published event slug, or a private rehearsal label like hack-night-9-5")
      .setRequired(true)
      .setMaxLength(THREAD_NAME_LIMIT)
      .setAutocomplete(true),
  );

function unavailable() {
  return Result.err(
    new Transient({
      operation: "open image drop",
      detail: "I couldn't verify the photo destination.",
    }),
  );
}

/** A private thread never gets a CMS batch, even if a matching event exists. */
async function rehearse(
  interaction: ChatInputCommandInteraction,
  target: HackNightSettings,
  label: string,
): Promise<Result<string, ImageDropError>> {
  if (target.archive || interaction.channelId !== target.channelId)
    return Result.ok("Run this rehearsal directly in the approved private Hack Night room.");
  const destination = await hackNightChannel(interaction.client, target);
  if (Result.isError(destination)) return Result.err(destination.error);
  const created = await hackNightWrite(target, "open private photo thread", () =>
    destination.value.threads.create({
      name: ("Private Image Drop — " + label).slice(0, THREAD_NAME_LIMIT),
      type: ChannelType.PrivateThread,
      invitable: false,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    }),
  );
  if (Result.isError(created)) return Result.err(created.error);
  const thread = created.value;
  if (
    thread.type !== ChannelType.PrivateThread ||
    thread.parentId !== target.channelId ||
    thread.guildId !== DISCORD_GUILD_ID ||
    thread.ownerId !== interaction.client.user.id
  )
    return unavailable();
  const invited = await hackNightWrite(target, "invite image drop organizer", () =>
    thread.members.add(interaction.user.id),
  );
  return Result.ok(
    `I opened <#${thread.id}> for a private rehearsal. Photos stay in Discord and won't appear in the public gallery.` +
      (Result.isError(invited) ? " I couldn't confirm your invitation." : ""),
  );
}

async function openDrop(
  interaction: ChatInputCommandInteraction,
  deps: DropDependencies,
  event: CmsEvent,
): Promise<Result<string, ImageDropError>> {
  const { target, drops } = deps;
  const destination = await hackNightChannel(interaction.client, target);
  if (Result.isError(destination)) return Result.err(destination.error);
  const channel = destination.value;
  const announcement = await hackNightWrite(target, "announce photo drop", () =>
    channel.send({
      content: `📸 **Image drop for ${event.name.slice(0, 200)}**\n\nPost photos in this thread to add them to the event gallery. React ❌ on your own post to remove a photo.`,
      allowedMentions: { parse: [] },
      nonce: interaction.id,
      enforceNonce: true,
    }),
  );
  if (Result.isError(announcement)) return Result.err(announcement.error);
  const post = announcement.value;
  const bot = interaction.client.user.id;
  if (post.channelId !== target.channelId || post.author.id !== bot) return unavailable();

  const opened = await hackNightWrite(target, "open photo drop thread", () =>
    post.startThread({
      name: ("Image Drop — " + event.name).slice(0, THREAD_NAME_LIMIT),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    }),
  );
  if (Result.isError(opened)) return Result.err(opened.error);
  const thread = opened.value;
  if (
    thread.id !== post.id ||
    thread.type !== ChannelType.PublicThread ||
    thread.parentId !== target.channelId ||
    thread.guildId !== DISCORD_GUILD_ID ||
    thread.ownerId !== bot ||
    !(await target.renew())
  )
    return unavailable();
  const stored = await drops.set(thread.id, {
    batchId: event.slug,
    source: MediaSource.Drop,
    label: event.name,
    event,
  });
  if (Result.isError(stored)) {
    // A timeout can mask a successful write. Verify the original receipt before any cleanup.
    const existing = await drops.get(thread.id);
    if (
      Result.isError(existing) ||
      existing.value?.event?.id !== event.id ||
      existing.value.batchId !== event.slug ||
      existing.value.source !== MediaSource.Drop
    ) {
      await hackNightWrite(target, "mark photo drop unavailable", () =>
        post.edit({
          content: "Photo uploads are unconfirmed. Please wait for an organizer before posting.",
          allowedMentions: { parse: [] },
        }),
      );
      return Result.ok(
        `I opened <#${thread.id}> but couldn't verify its gallery link. Check the thread before trying again.`,
      );
    }
  }
  return Result.ok(
    `I opened <#${thread.id}> for **${event.name.slice(0, 200)}** (\`${event.slug}\`).`,
  );
}

async function run(
  interaction: ChatInputCommandInteraction,
  deps: DropDependencies,
): Promise<Result<string, ImageDropError>> {
  const role = roleOf(interaction);
  if (interaction.guildId !== DISCORD_GUILD_ID || !roleAtLeast(role, UserRole.Organizer))
    return Result.err(
      new Forbidden({ required: UserRole.Organizer, actual: role, subject: "/image-drop" }),
    );
  const slug = interaction.options.getString(EVENT_OPTION, true).trim().toLowerCase();
  if (!isEventSlug(slug)) return Result.ok("Use an event slug like `hack-night-9-5`.");
  if (!(await deps.target.renew())) return unavailable();
  if (deps.target.restricted) return rehearse(interaction, deps.target, slug);
  if (!deps.cms || !deps.target.archive) return unavailable();

  const found = await deps.cms.findEventBySlug(slug);
  if (Result.isError(found)) {
    if (!isPermissionDenied(found.error)) return Result.err(found.error);
    return Result.ok("The CMS denied access to the event. Check the service account permissions.");
  }
  if (!found.value?.published || found.value.slug !== slug)
    return Result.ok("I couldn't verify a published event with that slug.");

  return openDrop(interaction, deps, found.value);
}

/** Recheck the caller and the destination audience separately before each effect. */
export function imageDropCommand(deps: DropDependencies) {
  return {
    builder,
    autocomplete: eventAutocomplete(deps.directory),
    execute: async (interaction, runtime) => {
      if (!runtime || !(await runtime.renew())) return unavailable();
      if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const target = {
        ...deps.target,
        renew: async () => {
          const allowed = deps.target.restricted
            ? await deps.target.renew()
            : deps.target.archive && (await deps.target.canArchive());
          return allowed && runtime.renew();
        },
      };
      const outcome = await run(interaction, { ...deps, target });
      if (Result.isError(outcome)) return Result.err(outcome.error);
      if (!(await runtime.renew())) return unavailable();
      await interaction.editReply({ content: outcome.value, allowedMentions: { parse: [] } });
      return Result.ok(undefined);
    },
  } satisfies SlashCommand;
}
