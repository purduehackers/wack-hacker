import { httpStatusOf, messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import { MessageFlags } from "discord.js";
import type { MessageReplyOptions } from "discord.js";

import { defineEvent } from "../framework/events.ts";
import type { Deduplicator } from "../framework/events.ts";
import { findGitHubCodeLinks } from "../integrations/github-code.ts";
import type { GitHubCodeClient } from "../integrations/github-code.ts";

/** Send one code preview per message and suppress the original embeds after delivery. */
export async function replyWithGitHubCode(
  message: {
    readonly id: string;
    readonly content: string;
    readonly reply: (options: MessageReplyOptions) => Promise<unknown>;
    readonly suppressEmbeds: (suppress: boolean) => Promise<unknown>;
  },
  deps: {
    readonly github: GitHubCodeClient;
    readonly dedup: Deduplicator;
  },
) {
  const links = findGitHubCodeLinks(message.content);
  if (links.length === 0) return Result.ok(undefined);

  // Start downloads while Redis checks the claim. Only the winner can reply.
  const [claimed, outcomes] = await Promise.all([
    deps.dedup.claim(`github-code-preview:${message.id}`),
    Promise.all(links.map(deps.github.preview)),
  ]);
  if (!claimed) return Result.ok(undefined);
  const [previews, errors] = Result.partition(outcomes);
  const embeds = previews.filter((preview) => preview !== undefined);
  if (embeds.length > 0) {
    const sent = await Result.tryPromise({
      try: () =>
        message.reply({
          embeds,
          allowedMentions: { parse: [], repliedUser: false },
          flags: MessageFlags.SuppressNotifications,
        }),
      catch: (cause) =>
        new Transient({ operation: "send GitHub code preview", detail: messageOf(cause) }),
    });
    if (Result.isError(sent)) return sent;

    // Discord can still show a delayed unfurl after this PATCH.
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
export function githubCodePreview(github: GitHubCodeClient, dedup: Deduplicator) {
  return defineEvent({
    name: "github-code-preview",
    kind: "message",
    handle: async (message, context) => {
      if (
        context.isBotMention ||
        !message.inGuild() ||
        message.flags.has(MessageFlags.SuppressEmbeds)
      )
        return Result.ok(undefined);

      return replyWithGitHubCode(message, { github, dedup });
    },
  });
}
