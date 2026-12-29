/** @fileoverview Check the original author, source and channel again on every publication attempt. */
import { Result } from "better-result";
import { ChannelType, MessageFlags, PermissionFlagsBits, type Message } from "discord.js";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { Forbidden } from "../../shared/core/errors.ts";
import { isOptedOut } from "../../shared/core/privacy.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";

type Privacy = Pick<RedisClient, "sismember">;

/** Never publish a channel name that Discord hides from ordinary PH members. */
export async function publicRoom(client: Message["client"], id: string) {
  const denied = new Forbidden({
    subject: "public mirror",
    required: "public room",
    actual: "unverified",
  });
  const read = await Result.tryPromise(async () => {
    const room = await client.channels.fetch(id, { force: true });
    if (
      room?.type !== ChannelType.GuildText ||
      room.guildId !== DISCORD_GUILD_ID ||
      room.id !== id ||
      (room.parentId && DISCORD_IDS.categories.INTERNAL.has(room.parentId))
    )
      return Result.err(denied);
    const everyone = await room.guild.roles.fetch(DISCORD_GUILD_ID, { force: true });
    return everyone && room.permissionsFor(everyone).has(PermissionFlagsBits.ViewChannel)
      ? Result.ok(room)
      : Result.err(denied);
  });
  return Result.isOk(read) ? read.value : Result.err(denied);
}

async function sharedSource(message: Message, allowed: ReadonlySet<string>, redis: Privacy) {
  if (!message.messageSnapshots.size) return true;
  const origin = message.reference;
  if (!origin?.messageId || !allowed.has(origin.channelId) || origin.guildId !== DISCORD_GUILD_ID)
    return false;
  const id = origin.messageId;
  const room = await publicRoom(message.client, origin.channelId);
  if (Result.isError(room)) return false;
  const loaded = await Result.tryPromise(() =>
    room.value.messages.fetch({ message: id, force: true, cache: false }),
  );
  if (Result.isError(loaded)) return false;
  const source = loaded.value;
  return !(
    source.webhookId ||
    source.author.bot ||
    source.editedTimestamp ||
    source.messageSnapshots.size ||
    (await isOptedOut(redis, source.author.id))
  );
}

/** Recheck forwarded sources too. A snapshot can outlive its public source. */
export async function mirrorAllowed(
  message: Message,
  allowed: ReadonlySet<string>,
  redis: Privacy,
) {
  if (
    message.guildId !== DISCORD_GUILD_ID ||
    !allowed.has(message.channelId) ||
    message.author.bot ||
    message.webhookId ||
    message.system
  )
    return false;
  const eligible = await Result.tryPromise(async () => {
    const room = await publicRoom(message.client, message.channelId);
    if (Result.isError(room)) return false;
    const fresh = await room.value.messages.fetch({
      message: message.id,
      force: true,
      cache: false,
    });
    return (
      fresh.id === message.id &&
      fresh.channelId === message.channelId &&
      fresh.author.id === message.author.id &&
      fresh.messageSnapshots.size === message.messageSnapshots.size &&
      fresh.content === message.content &&
      fresh.editedTimestamp === message.editedTimestamp &&
      fresh.attachments.size === message.attachments.size &&
      fresh.attachments.every((file) => message.attachments.has(file.id)) &&
      fresh.flags.has(MessageFlags.SuppressEmbeds) ===
        message.flags.has(MessageFlags.SuppressEmbeds) &&
      fresh.embeds.length === message.embeds.length &&
      fresh.embeds.every((card, index) => message.embeds[index]?.equals(card)) &&
      (await sharedSource(fresh, allowed, redis)) &&
      !(await isOptedOut(redis, fresh.author.id))
    );
  });
  return Result.isOk(eligible) && eligible.value;
}
