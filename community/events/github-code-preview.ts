/** @fileoverview Recheck the source and the writer before each Discord mutation. */
import { Result } from "better-result";
import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  type Message,
  type MessageReplyOptions,
} from "discord.js";

import { httpStatusOf, messageOf, Transient, UpstreamError } from "../../shared/core/errors.ts";
import { access } from "../../shared/discord-access.ts";
import { guildId } from "../../shared/discord-members.ts";
import { retryable } from "../../shared/nonce.ts";
import { defineEvent } from "../framework/events.ts";
import { findGitHubCodeLinks } from "../integrations/github-code.ts";
import type { GitHubCodeClient } from "../integrations/github-code.ts";

function previewable(message: Message) {
  return (
    message.guildId === guildId &&
    !message.author.bot &&
    !message.webhookId &&
    !message.system &&
    !message.editedTimestamp &&
    retryable(message.createdTimestamp, Date.now()) &&
    !message.flags.has(MessageFlags.SuppressEmbeds)
  );
}

/** Community forums support public previews without enabling agent sessions in the forum. */
async function forumAccess(message: Message<true>, parent: string) {
  const { client, channelId, author } = message;
  return Result.tryPromise(async () => {
    const directory = await client.channels.fetch(parent, { force: true });
    const room = await client.channels.fetch(channelId, { force: true });
    if (
      directory?.type !== ChannelType.GuildForum ||
      directory.id !== parent ||
      directory.guildId !== guildId ||
      room?.type !== ChannelType.PublicThread ||
      room.id !== channelId ||
      room.parentId !== parent ||
      room.guildId !== guildId
    )
      return "ignore" as const;
    const member = await directory.guild.members.fetch({ user: author.id, force: true });
    if (
      member.id !== author.id ||
      !directory.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)
    )
      return "ignore" as const;
    return { room, member };
  });
}

/** A source edit, deletion or withdrawn membership retires both the preview and the follow-up edit. */
function authorize(message: Message<true>, renew: () => Promise<boolean>) {
  const { channel, author, content, client, channelId, id } = message;
  const parent = channel.isThread() ? channel.parentId : channelId;
  return async () => {
    if (!parent) return false;
    const checked =
      channel.isThread() && channel.parent?.type === ChannelType.GuildForum
        ? await forumAccess(message, parent)
        : await access(client, channelId, parent, author.id);
    if (Result.isError(checked) || checked.value === "ignore" || checked.value.member.pending)
      return false;
    const { room } = checked.value;
    const fresh = await Result.tryPromise({
      try: () => room.messages.fetch({ message: id, force: true, cache: false }),
      catch: (cause) =>
        new Transient({ operation: "check GitHub source message", detail: messageOf(cause) }),
    });
    return (
      Result.isOk(fresh) &&
      fresh.value.id === id &&
      fresh.value.channelId === channelId &&
      fresh.value.author.id === author.id &&
      fresh.value.content === content &&
      previewable(fresh.value) &&
      (await renew()) &&
      retryable(message.createdTimestamp, Date.now())
    );
  };
}

/** The event router owns the source claim. Only an acknowledged reply may suppress the link. */
export async function replyWithGitHubCode(
  message: {
    readonly id: string;
    readonly content: string;
    readonly reply: (options: MessageReplyOptions) => Promise<{ id: string }>;
    readonly suppressEmbeds: (suppress: boolean) => Promise<unknown>;
  },
  deps: {
    readonly github: GitHubCodeClient;
    readonly authorized: () => Promise<boolean>;
  },
) {
  const links = findGitHubCodeLinks(message.content);
  if (links.length === 0) return Result.ok(undefined);

  const outcomes = await Promise.all(links.map(deps.github.preview));
  const [previews, errors] = Result.partition(outcomes);
  const embeds = previews.filter((preview) => preview !== undefined);
  if (embeds.length > 0) {
    if (!(await deps.authorized())) return Result.ok(undefined);
    const sent = await Result.tryPromise({
      try: () =>
        message.reply({
          embeds,
          nonce: "code:" + message.id,
          enforceNonce: true,
          failIfNotExists: true,
          allowedMentions: { parse: [], repliedUser: false },
          flags: MessageFlags.SuppressNotifications,
        }),
      catch: (cause) =>
        new Transient({ operation: "send GitHub code preview", detail: messageOf(cause) }),
    });
    if (Result.isError(sent)) return sent;
    if (!sent.value.id)
      return Result.err(
        new Transient({ operation: "send GitHub code preview", detail: "Missing receipt" }),
      );

    if (!(await deps.authorized())) return Result.ok(undefined);
    const suppressed = await Result.tryPromise({
      try: () => message.suppressEmbeds(true),
      catch: (cause) => {
        const status = httpStatusOf(cause);
        const detail = messageOf(cause);
        return status !== undefined &&
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 429
          ? new UpstreamError({
              service: "discord",
              status,
              detail: `suppress GitHub link embeds: ${detail}`,
            })
          : new Transient({ operation: "suppress GitHub link embeds", detail });
      },
    });
    if (Result.isError(suppressed)) return suppressed;
  }
  return errors[0] === undefined ? Result.ok(undefined) : Result.err(errors[0]);
}

/** Preview public code links in guild messages that allow embeds. */
export function githubCodePreview(github: GitHubCodeClient) {
  return defineEvent({
    name: "github-code-preview",
    kind: "message",
    matches: (message) => previewable(message) && findGitHubCodeLinks(message.content).length > 0,
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      if (context.isBotMention || !message.inGuild() || !previewable(message))
        return Result.ok(undefined);

      return replyWithGitHubCode(message, {
        github,
        authorized: authorize(message, context.renew),
      });
    },
  });
}
