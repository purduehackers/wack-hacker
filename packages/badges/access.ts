/** @fileoverview Discord verifies the clicker. Only the private interaction may carry an ID claim. */

import { discordSnowflake } from "@wack/discord/formats.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "@wack/discord/index.ts";
import { Transient } from "@wack/io/errors.ts";
import { Result } from "better-result";
import {
  ButtonStyle,
  ComponentType,
  InteractionType,
  MessageFlags,
  Routes,
} from "discord-api-types/v10";
import type { Client, InteractionEditReplyOptions, User } from "discord.js";
import { z } from "zod";

import type { BadgeIntegration } from "./delivery.ts";
import type { BadgeStatus } from "./service.ts";

const DENIED = "This workshop link is unavailable. Check your role and use the latest badge reply.";

type Identity = Pick<User, "id">;

export interface BadgeMember {
  readonly guildId: string | null;
  readonly channelId: string;
  readonly member: { user: Identity } | null;
  readonly user: Pick<User, "id" | "bot">;
  readonly channel: {
    id: string;
    guildId?: string;
    parentId?: string | null;
    isThread(): boolean;
  } | null;
}

export interface BadgeButton extends BadgeMember {
  readonly customId: string;
  readonly client: { user: Identity; rest: Pick<Client["rest"], "get"> };
  readonly message: {
    author: Identity;
    channelId: string;
    reference?: { messageId?: string | null | undefined } | null;
    interactionMetadata: {
      id: string;
      type: InteractionType;
      user: Identity;
      originalResponseMessageId: string | null;
    } | null;
    embeds: readonly { footer: { text: string } | null }[];
  };
  deferReply(options: { flags: MessageFlags.Ephemeral }): Promise<unknown>;
  editReply(options: InteractionEditReplyOptions): Promise<unknown>;
}

/** A DM or an unresolved member cannot establish a designer's Discord identity. */
export function inBadgeThread(interaction: BadgeMember, parentId: string) {
  const { channel, user } = interaction;
  return (
    interaction.guildId === DISCORD_GUILD_ID &&
    interaction.member?.user.id === user.id &&
    !user.bot &&
    channel?.isThread() &&
    channel.parentId === parentId &&
    channel.guildId === DISCORD_GUILD_ID &&
    channel.id === interaction.channelId
  );
}

/** No bearer, identity, artwork or workshop URL belongs on a public button. */
export function badgeControls(status: BadgeStatus) {
  if (status.step === "done") return [];
  const draft = status.step === "draft";
  const button = {
    type: ComponentType.Button,
    style: ButtonStyle.Primary,
    custom_id: `badge:${draft ? "draft" : "handoff"}:${status.reviewId}:${status.version}`,
    label: draft ? "Review my artwork" : "Open for production",
  };
  return [{ type: ComponentType.ActionRow, components: [button] }];
}

const control = z.tuple([
  z.literal("badge"),
  z.enum(["draft", "handoff"]),
  z.uuid(),
  z
    .string()
    .regex(/^(?:0|[1-9]\d{0,15})$/u)
    .transform(Number)
    .pipe(z.int().nonnegative()),
]);

const membership = z.object({
  user: z.object({ id: discordSnowflake, bot: z.literal(false).optional() }),
  roles: z.array(discordSnowflake),
  pending: z.literal(false).optional(),
});

/** A role cached at submission time cannot authorize a new production handoff. */
async function currentMember(button: BadgeButton, handoff: boolean) {
  const response = await Result.tryPromise(() =>
    button.client.rest.get(Routes.guildMember(DISCORD_GUILD_ID, button.user.id)),
  );
  if (Result.isError(response)) return false;
  const current = membership.safeParse(response.value).data;
  return (
    current?.user.id === button.user.id &&
    (!handoff ||
      current.roles.includes(DISCORD_IDS.roles.BADGER) ||
      current.roles.includes(DISCORD_IDS.roles.ORGANIZER))
  );
}

async function designer(button: BadgeButton) {
  const original = button.message.interactionMetadata;
  if (original)
    return original.type === InteractionType.ApplicationCommand &&
      !original.originalResponseMessageId
      ? Result.ok(original)
      : Result.err(DENIED);
  const id = button.message.reference?.messageId;
  if (!id) return Result.err(DENIED);
  const reply = await button.client.rest.get(Routes.channelMessage(button.channelId, id));
  const source = z
    .object({
      id: z.literal(id),
      channel_id: z.literal(button.channelId),
      author: z.object({ id: discordSnowflake }),
    })
    .safeParse(reply).data;
  return source ? Result.ok({ id, user: source.author }) : Result.err(DENIED);
}
async function privateReply(
  button: BadgeButton,
  badges: BadgeIntegration,
  renew?: () => Promise<boolean>,
) {
  const parsed = control.safeParse(button.customId.split(":"));

  if (
    !parsed.success ||
    !inBadgeThread(button, badges.channelId) ||
    button.message.author.id !== button.client.user.id ||
    button.message.channelId !== button.channelId
  )
    return DENIED;
  const [, action, reviewId, version] = parsed.data;
  if (button.message.embeds[0]?.footer?.text !== `${reviewId} · v${version}`) return DENIED;
  const found = await designer(button);
  if (found.isErr()) return DENIED;
  const source = found.value;
  const handoff = action === "handoff";
  if (handoff ? !(await currentMember(button, true)) : source.user.id !== button.user.id)
    return DENIED;
  if (renew && !(await renew())) return DENIED;

  const access = await badges.api.access({
    reviewId,
    version,
    threadId: button.channelId,
    sourceMessageId: source.id,
    userId: source.user.id,
    actorId: button.user.id,
    canPublish: handoff,
  });
  if (Result.isError(access) || !(await currentMember(button, handoff))) return DENIED;
  return `[Open the workshop](${access.value}) and sign in with Purdue Hackers ID. This private link is for you only.`;
}

/** Discord errors can include both the webhook token and the entire private reply. */
export async function openBadgeWorkshop(
  button: BadgeButton,
  badges: BadgeIntegration,
  renew?: () => Promise<boolean>,
) {
  const sent = await Result.tryPromise({
    try: async () => {
      if (renew && !(await renew())) return;
      await button.deferReply({ flags: MessageFlags.Ephemeral });
      const content = await privateReply(button, badges, renew);
      if (renew && !(await renew())) return;
      await button.editReply({
        content,
        allowedMentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      });
    },
    catch: () =>
      new Transient({ operation: "open badge workshop", detail: "private reply unavailable" }),
  });
  if (Result.isError(sent)) console.warn(sent.error.message);
}
