/** @fileoverview Only the author of an explicit opt-in or opt-out can change their WACKY role. */
import { Result } from "better-result";
import { MessageType, type Message } from "discord.js";

import { DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { messageOf, Transient } from "../../shared/core/errors.ts";
import { guildId } from "../../shared/discord-members.ts";
import { retryable } from "../../shared/nonce.ts";
import { defineEvent } from "../framework/events.ts";

const roleId = DISCORD_IDS.roles.WACKY;
const optIn = /^wackity\s+hackity\s+praise\s+me[.!]?$/iu;
const optOut = /^wackity\s+hackity\s+go\s+away[.!]?$/iu;

/** Quotes, forwards, replies and edits cannot grant a role. */
export function preference(
  message: Pick<Message, "guildId" | "webhookId" | "editedTimestamp" | "type" | "content"> & {
    author: { bot: boolean };
  },
) {
  if (
    message.guildId !== guildId ||
    message.webhookId ||
    message.editedTimestamp ||
    message.type !== MessageType.Default ||
    message.author.bot
  )
    return "ignore";
  const text = message.content.trim();
  if (optIn.test(text)) return "grant";
  if (optOut.test(text)) return "revoke";
  return "ignore";
}

async function cosmeticRole(message: Message<true>) {
  const lookup = await Result.tryPromise(() => message.guild.roles.fetch(roleId, { force: true }));
  if (Result.isError(lookup)) return false;
  const role = lookup.value;
  if (!role?.editable || role.id !== roleId || role.managed || role.permissions.bitfield !== 0n)
    return false;
  const channels = await Result.tryPromise(() => message.guild.channels.fetch());
  return (
    Result.isOk(channels) &&
    channels.value.every(
      (room) => !!room && !room.permissionOverwrites.cache.get(roleId)?.allow.bitfield,
    )
  );
}

export const praise = defineEvent({
  name: "praise",
  kind: "message",
  matches: (message) => preference(message) !== "ignore",
  dedupKey: (message) => message.id,
  handle: async (message, context) => {
    const action = preference(message);
    if (
      action === "ignore" ||
      context.isBotMention ||
      !message.inGuild() ||
      !retryable(message.createdTimestamp, Date.now())
    )
      return Result.ok(undefined);

    return Result.tryPromise({
      try: async () => {
        const owner = message.author.id;
        const granting = action === "grant";
        const member = await message.guild.members.fetch({ user: owner, force: true });
        if (
          member.id !== owner ||
          member.user.bot ||
          member.pending ||
          member.roles.cache.has(roleId) === granting ||
          !(await cosmeticRole(message))
        )
          return;
        const fresh = await message.channel.messages.fetch({
          message: message.id,
          force: true,
          cache: false,
        });
        if (
          fresh.id !== message.id ||
          fresh.author.id !== owner ||
          fresh.channelId !== message.channelId ||
          preference(fresh) !== action ||
          !(await context.renew()) ||
          !retryable(message.createdTimestamp, Date.now())
        )
          return;
        if (granting) await member.roles.add(roleId);
        else await member.roles.remove(roleId);
        if (await context.renew()) await fresh.react(granting ? "🥳" : "🤐");
      },
      catch: (cause) => new Transient({ operation: "change WACKY role", detail: messageOf(cause) }),
    });
  },
});
