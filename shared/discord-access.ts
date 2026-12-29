/** @fileoverview Discord.js message addressing and current channel access. */
import { Result } from "better-result";
import { ChannelType, type Client, PermissionFlagsBits } from "discord.js";

import { guildId } from "./discord-members.ts";

/** Only an actual mention or a direct reply to this bot can activate a new conversation. */
export function addressed(content: string, bot: string, mentioned: boolean, replyAuthor?: string) {
  if (replyAuthor === bot) return true;
  const direct = content.trimStart();
  return mentioned && (direct.startsWith("<@" + bot + ">") || direct.startsWith("<@!" + bot + ">"));
}

/** Discord resolves thread permissions through the cached parent. Refresh it before each decision. */
export async function refreshAccess(
  client: Client<true>,
  channel: string,
  parent: string,
  owner: string,
) {
  return Result.tryPromise(async () => {
    const checkedAt = Date.now();
    const directory = client.channels.fetch(parent, { force: true });
    const lookup = { user: owner, force: true };
    const [home, room, current] = await Promise.all([
      directory,
      channel === parent ? directory : client.channels.fetch(channel, { force: true }),
      client.guilds.cache.get(guildId)?.members.fetch(lookup),
    ]);
    if (
      home?.id !== parent ||
      (home.type !== ChannelType.GuildText && home.type !== ChannelType.GuildForum) ||
      home.guildId !== guildId
    )
      return "ignore" as const;
    if (
      room?.id !== channel ||
      room.type === ChannelType.GuildForum ||
      !(
        room === home ||
        (room.type === ChannelType.PublicThread &&
          room.parentId === parent &&
          room.guildId === guildId)
      )
    )
      return "ignore" as const;
    const member = current ?? (await home.guild.members.fetch(lookup));
    if (member.id !== owner || !home.permissionsFor(member).has(PermissionFlagsBits.ViewChannel))
      return "ignore" as const;
    return { home: home.type === ChannelType.GuildForum ? room : home, room, member, checkedAt };
  });
}

/** Delivery needs a fresh destination and member even after a successful intake check. */
export async function access(client: Client<true>, channel: string, parent: string, owner: string) {
  const result = await refreshAccess(client, channel, parent, owner);
  return result.map((scope) =>
    scope === "ignore" ? scope : { room: scope.room, member: scope.member },
  );
}
