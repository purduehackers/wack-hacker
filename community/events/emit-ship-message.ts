/**
 * @fileoverview Mirror `#ship` posts and deletions to ships.purduehackers.com.
 *
 * Forwarded posts can carry their text and media entirely in a snapshot.
 * Include both sources when building the gallery entry.
 */

import { Result } from "better-result";
import { calculateUserDefaultAvatarIndex } from "discord.js";
import type { Attachment, Message } from "discord.js";

import { DISCORD_IDS, DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { defineEvent } from "../framework/events.ts";
import type { ShipAttachmentInput, ShipsClient } from "../integrations/ships.ts";
import { postContent } from "../utils/post-content.ts";
import { submissionState } from "./auto-thread.ts";
import { mirrorAllowed } from "./ship-scope.ts";

/** Truncate long titles here so the gallery keeps the ellipsis. */
const MAX_TITLE_CHARS = 100;

interface MediaDimensions {
  width?: number;
  height?: number;
}

function shipAttachments(message: Message): readonly ShipAttachmentInput[] {
  const collected: ShipAttachmentInput[] = [];

  const add = (attachment: Attachment): void => {
    const { contentType, width, height } = attachment;
    if (!contentType || !(contentType.startsWith("image/") || contentType.startsWith("video/")))
      return;
    const dimensions: MediaDimensions = {};
    if (width !== null) dimensions.width = width;
    if (height !== null) dimensions.height = height;
    collected.push({
      sourceUrl: attachment.url,
      type: contentType,
      filename: attachment.name,
      ...dimensions,
    });
  };

  for (const attachment of message.attachments.values()) add(attachment);
  for (const snapshot of message.messageSnapshots.values()) {
    for (const attachment of snapshot.attachments.values()) add(attachment);
  }

  return collected;
}

function shipTitle(content: string): string {
  const firstLine = content.split("\n", 1)[0]?.trim() ?? "";
  return firstLine.length > MAX_TITLE_CHARS
    ? `${firstLine.slice(0, MAX_TITLE_CHARS)}...`
    : firstLine;
}

function avatarUrlFor(userId: string, avatarHash: string | null): string {
  if (avatarHash !== null) {
    return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png?size=128`;
  }
  const index = calculateUserDefaultAvatarIndex(userId);
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/** Share eligible posts only when the author allows public uploads. */
export function emitShipMessage(
  ships: ShipsClient,
  redis: Pick<RedisClient, "sismember">,
  rooms: ReadonlySet<string>,
) {
  return defineEvent({
    name: "emit-ship-message",
    kind: "message",
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      if (context.isBotMention) return Result.ok(undefined);
      if (message.channelId !== DISCORD_IDS.channels.SHIP) return Result.ok(undefined);
      if (!rooms.has(message.channelId)) return Result.ok(undefined);

      const shipText = postContent(message);
      if (submissionState(message, "ship") !== "valid") return Result.ok(undefined);

      const attachments = shipAttachments(message);
      const created = await ships.createShip(
        {
          userId: message.author.id,
          username: message.member?.displayName ?? message.author.username,
          avatarUrl: avatarUrlFor(message.author.id, message.author.avatar),
          messageId: message.id,
          title: shipTitle(shipText) || undefined,
          content: shipText,
          attachments,
        },
        async () => (await mirrorAllowed(message, rooms, redis)) && context.renew(),
      );

      return Result.map(created, () => undefined);
    },
  });
}

/** Remove the matching gallery entry when Discord deletes the original post. */
export function deleteShipMessage(ships: ShipsClient) {
  return defineEvent({
    name: "delete-ship-message",
    kind: "messageDelete",
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      if (message.guildId !== DISCORD_GUILD_ID || message.channelId !== DISCORD_IDS.channels.SHIP)
        return Result.ok(undefined);

      // The client treats a missing entry as a successful no-op.
      const removed = await ships.deleteShipByMessageId(message.id, context.renew);
      return Result.map(removed, () => undefined);
    },
  });
}
