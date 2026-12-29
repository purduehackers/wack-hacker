/**
 * @fileoverview Mirror public Discord messages to the Purdue Hackers dashboard.
 *
 * Only the bot can resolve names and role colors, so it sends both Markdown and HTML.
 * Check channel visibility and author privacy before resolving mentions or publishing.
 */

import {
  type Resolver,
  discordRemarkRehypeHandlers,
  remarkDiscord,
} from "@purduehackers/discord-markdown-utils";
import { Result } from "better-result";
import { MessageFlags } from "discord.js";
import type { Message } from "discord.js";
import rehypeStringify from "rehype-stringify";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import { DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { messageOf, Transient } from "../../shared/core/errors.ts";
import { wireNull } from "../../shared/core/json.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { retryResult, upstreamRetry } from "../core/result/retry.ts";
import { defineEvent } from "../framework/events.ts";
import { TIME_ZONE } from "../utils/dates.ts";
import { submissionState } from "./auto-thread.ts";
import { mirrorAllowed, publicRoom } from "./ship-scope.ts";

/** Return the renderer's null marker when Discord cannot resolve a mention. */
function createResolver(client: Message["client"], guildId: string): Resolver {
  return {
    user: async ({ id }) => {
      const lookup = await Result.tryPromise(async () => {
        const guild = await client.guilds.fetch(guildId);
        return guild.members.fetch(id);
      });
      const member = lookup.unwrapOr(wireNull);
      return member?.nickname ?? member?.user.globalName ?? member?.user.username ?? wireNull;
    },

    channel: async ({ id }) => {
      const lookup = await publicRoom(client, id);
      return Result.isOk(lookup) ? lookup.value.name : wireNull;
    },

    role: async ({ id }) => {
      const lookup = await Result.tryPromise(async () => {
        const guild = await client.guilds.fetch(guildId);
        return guild.roles.fetch(id);
      });
      const role = lookup.unwrapOr(wireNull);
      if (!role) return wireNull;
      // Discord uses 0 for "no colour", which must not render as #000000.
      const color = role.color === 0 ? undefined : `#${role.color.toString(16).padStart(6, "0")}`;
      return color === undefined ? { name: role.name } : { name: role.name, color };
    },

    emoji: async ({ id, animated }) =>
      `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}`,

    timestamp: async ({ date }) => date.toLocaleString("en-us", { timeZone: TIME_ZONE }),
  };
}

async function renderHtml(content: string, resolver: Resolver): Promise<string> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkDiscord, { resolver })
    .use(remarkRehype, { handlers: discordRemarkRehypeHandlers })
    .use(rehypeStringify);

  return String(await processor.process(content));
}

function visibleEmbeds(message: Pick<Message, "embeds" | "flags">) {
  return message.flags.has(MessageFlags.SuppressEmbeds) ? [] : message.embeds;
}

/** Publish new messages and refresh visible embeds when Discord updates a preview. */
export function emitDashboardMessages(deps: {
  readonly apiUrl: string;
  readonly apiToken: string;
  readonly redis: Pick<RedisClient, "sismember">;
  readonly rooms: ReadonlySet<string>;
}) {
  const dashboardUrl = `${deps.apiUrl}/discord/bot`;

  async function publish(
    message: Message,
    context: { isBotMention: boolean; renew: () => Promise<boolean> },
    embedRevision?: number,
  ) {
    if (context.isBotMention || !deps.rooms.has(message.channelId)) return Result.ok(undefined);
    if (!message.inGuild()) return Result.ok(undefined);
    const kind = message.channelId === DISCORD_IDS.channels.SHIP ? "ship" : "checkpoint";
    if (submissionState(message, kind) !== "valid") return Result.ok(undefined);
    const { content } = message;
    const attachments = [...message.attachments.values()].map((file) => file.url);
    const embeds = visibleEmbeds(message).map((card) => card.toJSON());
    if (!(await mirrorAllowed(message, deps.rooms, deps.redis))) return Result.ok(undefined);

    const html = await renderHtml(content, createResolver(message.client, message.guildId));

    return retryResult(async () => {
      if (!(await mirrorAllowed(message, deps.rooms, deps.redis)) || !(await context.renew()))
        return Result.ok(undefined);
      const sent = await Result.tryPromise({
        try: () =>
          fetch(dashboardUrl, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${deps.apiToken}`,
            },
            body: JSON.stringify({
              id: message.id,
              channel: { id: message.channelId, name: message.channel.name },
              author: {
                id: message.author.id,
                name: message.member?.displayName ?? message.author.username,
                avatarHash: message.author.avatar,
              },
              timestamp: message.createdAt.toISOString(),
              content: { markdown: content, html },
              attachments,
              embeds,
              embedRevision,
            }),
          }),
        catch: (cause) =>
          new Transient({
            operation: "forward to dashboard",
            detail: messageOf(cause),
          }),
      });
      if (Result.isError(sent)) return Result.err(sent.error);
      const response = sent.value;
      if (response.ok) return Result.ok(undefined);
      const body = await Result.tryPromise(() => response.text());
      return Result.err(
        new Transient({
          operation: "forward to dashboard",
          detail: `${response.status} ${body.unwrapOr("").slice(0, 200)}`,
        }),
      );
    }, upstreamRetry);
  }

  return [
    defineEvent({
      name: "emit-dashboard-message",
      kind: "message",
      dedupKey: (message) => message.id,
      handle: (message, context) => publish(message, context),
    }),
    defineEvent({
      name: "update-dashboard-embeds",
      kind: "messageUpdate",
      handle: async ({ previous, message, receivedAt }, context) => {
        const before = visibleEmbeds(previous);
        const after = visibleEmbeds(message);
        if (
          !previous.partial &&
          before.length === after.length &&
          before.every((card, index) => after[index]?.equals(card))
        ) {
          return Result.ok(undefined);
        }
        return publish(message, context, receivedAt);
      },
    }),
  ];
}
