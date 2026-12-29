/** @fileoverview Members submit artwork in a badge thread. Production stays in the workshop. */

import { Result } from "better-result";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { Attachment, ChatInputCommandInteraction, Client, User } from "discord.js";

import { RecoveryRequired, Transient, UpstreamError } from "../../shared/core/errors.ts";
import type { KnownError } from "../../shared/core/errors.ts";
import {
  inBadgeThread,
  openBadgeWorkshop,
  type BadgeButton,
  type BadgeMember,
} from "../badges/access.ts";
import {
  PENDING,
  refreshBadge,
  retireBadge,
  trackBadge,
  type BadgeIntegration,
} from "../badges/delivery.ts";
import type { CommandRuntime, SlashCommand } from "../framework/commands.ts";

export const builder = new SlashCommandBuilder();
builder
  .setName("badge")
  .setDescription("Submit your SVG artwork for review in the badge workshop")
  .addAttachmentOption((option) =>
    option.setName("badge").setDescription("Badge SVG, up to 2 MiB").setRequired(true),
  )
  .addAttachmentOption((option) =>
    option.setName("stamp").setDescription("Optional stamp SVG, up to 2 MiB"),
  );

type File = Pick<Attachment, "name" | "url" | "size">;
type Identity = Pick<User, "id">;

interface BadgeInteraction
  extends BadgeMember, Pick<ChatInputCommandInteraction, "id" | "createdTimestamp"> {
  readonly user: Pick<User, "id" | "username" | "bot">;
  readonly client: { user: Identity; rest: Pick<Client["rest"], "get" | "patch"> };
  readonly options: {
    getAttachment(name: string, required: true): File;
    getAttachment(name: string): File | null;
  };
  reply(options: { content: string; withResponse: true }): Promise<{
    resource: { message: { id: string } | null } | null;
  }>;
  reply(options: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
  fetchReply(): Promise<{ id: string }>;
  editReply(content: string): Promise<unknown>;
}

/** Validate Discord's attachment metadata. The service parses the actual SVG. */
export function validArtwork(file: File) {
  const address = URL.parse(file.url);
  return (
    address?.protocol === "https:" &&
    ["cdn.discordapp.com", "media.discordapp.net"].includes(address.host) &&
    !address.username &&
    !address.password &&
    /^\/(?:ephemeral-)?attachments\/\d{17,20}\/\d{17,20}\/[^/]+$/u.test(address.pathname) &&
    file.name.length <= 256 &&
    /^[^/\\]+\.svg$/iu.test(file.name) &&
    Number.isSafeInteger(file.size) &&
    file.size > 0 &&
    file.size <= 2 * 1024 * 1024
  );
}

async function submit(
  interaction: BadgeInteraction,
  badges: BadgeIntegration,
  runtime?: CommandRuntime,
): Promise<Result<void, KnownError>> {
  if (runtime && !(await runtime.renew())) return Result.ok();
  const { user } = interaction;
  if (!inBadgeThread(interaction, badges.channelId)) {
    await interaction.reply({
      content: "Use /badge in a thread in the badges channel.",
      flags: MessageFlags.Ephemeral,
    });
    return Result.ok();
  }

  const design = interaction.options.getAttachment("badge", true);
  const stamp = interaction.options.getAttachment("stamp");
  const artwork = stamp ? [design, stamp] : [design];
  if (!artwork.every(validArtwork)) {
    await interaction.reply({
      content: "Please attach SVG files up to 2 MiB each.",
      flags: MessageFlags.Ephemeral,
    });
    return Result.ok();
  }

  const reply = await interaction.reply({ content: PENDING, withResponse: true });
  const post = reply.resource?.message ?? (await interaction.fetchReply());
  const context = { threadId: interaction.channelId, userId: user.id, messageId: interaction.id };
  const receipt = { ...context, replyId: post.id, startedAt: interaction.createdTimestamp };
  const tracked = await trackBadge(badges, receipt);
  if (runtime && !(await runtime.renew())) return Result.ok();
  if (Result.isError(tracked)) {
    await interaction.editReply("I couldn't track this submission. Your files haven't been sent.");
    return tracked;
  }
  if (!tracked.value) return Result.ok();
  const sent = await badges.api.submit({
    ...context,
    username: user.username,
    attachments: artwork.map(({ name, url, size }) => ({ filename: name, url, size })),
  });
  if (Result.isError(sent) && !RecoveryRequired.is(sent.error)) {
    if (runtime && !(await runtime.renew())) return Result.ok();
    const declined = UpstreamError.is(sent.error) && sent.error.status === 409;
    await interaction.editReply(
      declined
        ? "The workshop declined this submission. Check that you're the designer and the SVG files are valid."
        : "The badge workshop is unavailable. Please try again later.",
    );
    return retireBadge(badges, receipt);
  }
  const refreshed = await refreshBadge(
    badges,
    interaction.client.rest,
    interaction.client.user.id,
    receipt,
    runtime?.renew,
  );
  // The poller owns recovery. The dispatcher's retry prompt could duplicate a saved draft.
  if (Result.isError(refreshed) && Transient.is(refreshed.error)) return Result.ok();
  return refreshed;
}

/** The interaction ID anchors both the app reply and service retry checks. */
export function badgeCommand(badges: BadgeIntegration) {
  return {
    builder,
    button: (interaction: BadgeButton, runtime?: CommandRuntime) =>
      openBadgeWorkshop(interaction, badges, runtime?.renew),
    execute: async (interaction: BadgeInteraction, runtime?: CommandRuntime) =>
      Result.flatten(
        await Result.tryPromise({
          try: () => submit(interaction, badges, runtime),
          catch: () =>
            new Transient({ operation: "submit badge", detail: "Discord interaction unavailable" }),
        }),
      ),
  } satisfies SlashCommand;
}
