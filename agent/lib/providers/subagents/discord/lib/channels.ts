/** @fileoverview Validate channel ownership and project public channel and thread fields. */
import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { ChannelType, Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";
import { discordSnowflakeSchema, isoDateTime } from "./constants.ts";
import { compact, discordResponse } from "./response.ts";

const channelTypes = new Map<number, string>([
  [ChannelType.GuildText, "text"],
  [ChannelType.GuildVoice, "voice"],
  [ChannelType.GuildCategory, "category"],
  [ChannelType.GuildAnnouncement, "announcement"],
  [ChannelType.AnnouncementThread, "announcement_thread"],
  [ChannelType.PublicThread, "public_thread"],
  [ChannelType.PrivateThread, "private_thread"],
  [ChannelType.GuildStageVoice, "stage"],
  [ChannelType.GuildForum, "forum"],
  [ChannelType.GuildMedia, "media"],
]);

export const channelSchema = z.object({
  id: discordSnowflakeSchema,
  guild_id: discordSnowflakeSchema.optional(),
  name: z.string().nullish(),
  type: z.int(),
  topic: z.string().nullish(),
  parent_id: discordSnowflakeSchema.nullish(),
  position: z.int().optional(),
});

export const threadType = z.literal([
  ChannelType.AnnouncementThread,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
]);

export const threadSchema = channelSchema.extend({
  type: threadType,
  message_count: z.int().optional(),
  member_count: z.int().optional(),
  thread_metadata: z
    .object({
      archived: z.boolean(),
      locked: z.boolean().optional(),
      auto_archive_duration: z.int(),
      create_timestamp: z.string().nullish(),
      archive_timestamp: isoDateTime,
    })
    .optional(),
});
export type ThreadResult = z.output<typeof threadSchema>;

/** Restrict channel operations to the configured Discord server. */
export async function guildChannel(
  rest: REST,
  id: string,
): Promise<Result<z.output<typeof channelSchema>, UpstreamError>> {
  const channel = discordResponse(channelSchema, await rest.get(Routes.channel(id)), "get channel");
  if (Result.isError(channel)) return channel;
  if (channel.value.id !== id || channel.value.guild_id !== DISCORD_GUILD_ID) {
    return Result.err(
      new UpstreamError({
        service: "Discord",
        status: 403,
        detail: "channel is outside the managed guild",
      }),
    );
  }
  return channel;
}

/** Require a thread in this server before editing or deleting it. */
export async function guildThread(rest: REST, id: string) {
  const channel = await guildChannel(rest, id);
  if (Result.isError(channel)) return channel;
  if (!threadType.safeParse(channel.value.type).success) {
    return Result.err(
      new UpstreamError({ service: "Discord", status: 400, detail: "channel is not a thread" }),
    );
  }
  return channel;
}

function channelType(value: number) {
  return channelTypes.get(value) ?? `unknown(${value})`;
}

/** Project a channel for both layout and individual responses. */
export function summarizeChannel(channel: z.output<typeof channelSchema>) {
  return compact({
    id: channel.id,
    name: channel.name,
    type: channelType(channel.type),
    topic: channel.topic,
    parentId: channel.parent_id ?? undefined,
    position: channel.position,
  });
}

/** Expose archive state and activity counts for a thread. */
export function summarizeThread(thread: ThreadResult) {
  const metadata = thread.thread_metadata;
  return {
    id: thread.id,
    name: thread.name,
    parentId: thread.parent_id ?? wireNull,
    archived: metadata?.archived ?? false,
    locked: metadata?.locked ?? false,
    autoArchiveDuration: metadata?.auto_archive_duration ?? wireNull,
    messageCount: thread.message_count ?? 0,
    memberCount: thread.member_count ?? 0,
    createdAt: metadata?.create_timestamp ?? wireNull,
    type: channelType(thread.type),
  };
}
