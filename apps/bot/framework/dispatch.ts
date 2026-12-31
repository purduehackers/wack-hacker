/** @fileoverview The Discord bot binds command authority to an interaction and the current writer lease. */

import { discordId, includesChannel } from "@wack/discord/ids.ts";
import { DISCORD_IDS } from "@wack/discord/index.ts";
import { discordRead, guildId, recheckMember, type DiscordReader } from "@wack/discord/members.ts";
import { canUseBot, stagingDenied } from "@wack/discord/staging.ts";
import { Result } from "better-result";
import {
  ChannelType,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
} from "discord.js";
import { z } from "zod";

import type { Ledger } from "../coordination.ts";
import type { Settings } from "../settings.ts";
import type { SlashCommand } from "./commands.ts";

type Entry = ChatInputCommandInteraction | ButtonInteraction;
type Writer = Pick<Ledger, "renew" | "cas">;
const freshMember = z.object({ roles: z.array(discordId) });

function admitted(input: Entry, config: Settings, parent: string) {
  const room = input.channel;
  if (
    input.applicationId !== config.DISCORD_BOT_CLIENT_ID ||
    input.client.user.id !== config.DISCORD_BOT_CLIENT_ID ||
    input.guildId !== guildId ||
    input.user.bot ||
    input.member?.pending ||
    input.member?.user.id !== input.user.id ||
    !room ||
    room.isDMBased() ||
    room.guildId !== guildId ||
    room.id !== input.channelId ||
    (room.type !== ChannelType.GuildText && room.type !== ChannelType.PublicThread)
  )
    return false;
  return (
    (room.isThread() ? room.parentId : room.id) === parent &&
    includesChannel(config.DISCORD_CHANNEL_IDS, parent)
  );
}

function requirement(input: Entry, command: string) {
  if (command === "ping") return "member";
  if (command === "commit-overflow" && input.isChatInputCommand()) {
    const target = input.options.get("user");
    return !target || target.value === input.user.id ? "member" : "admin";
  }
  return "organizer";
}

/** Recheck the caller's live Discord role before each privileged command effect. */
function permission(
  input: Entry,
  role: ReturnType<typeof requirement>,
  config: Settings,
  parent: string,
  read: DiscordReader,
) {
  const owner = input.user.id;
  const verified: DiscordReader = async (path) => {
    const data = await read(path);
    if (path !== "/guilds/" + guildId + "/members/" + owner) return data;
    const roles = freshMember.safeParse(data).data?.roles;
    return roles?.some(
      (id) =>
        id === DISCORD_IDS.roles.ADMIN ||
        (role === "organizer" && id === DISCORD_IDS.roles.ORGANIZER),
    )
      ? data
      : {};
  };
  return async () => {
    if (!admitted(input, config, parent)) return false;
    if (role === "member") return true;
    return recheckMember({ owner, parent, thread: input.channelId, organizer: false }, verified);
  };
}

/** The initial response must reach Discord within three seconds. Deferred responses have a separate lifetime. */
function fresh(input: Entry) {
  const age = Date.now() - input.createdTimestamp;
  return age >= -1000 && age < 3000;
}

async function notice(input: Entry, content: string) {
  if (input.replied) return;
  if (input.deferred && input.ephemeral) await input.editReply({ content });
  else if (input.deferred) await input.followUp({ content, flags: MessageFlags.Ephemeral });
  else if (fresh(input)) await input.reply({ content, flags: MessageFlags.Ephemeral });
}

/** A workshop button belongs to the bot that sent its card. Claim each click once. */
export async function dispatchBadge(
  input: ButtonInteraction,
  config: Settings,
  ledger: Writer,
  open: (button: ButtonInteraction) => Promise<void>,
) {
  const parent = input.channel?.isThread() ? input.channel.parentId : input.channelId;
  if (
    !parent ||
    !admitted(input, config, parent) ||
    !fresh(input) ||
    !input.customId.startsWith("badge:") ||
    input.message.author.id !== config.DISCORD_BOT_CLIENT_ID ||
    input.message.channelId !== input.channelId
  )
    return;
  if (!(await ledger.cas("command:" + input.id, undefined, "claimed", 86_400))) return;
  if (canUseBot(config, input.user.id)) await open(input);
  else await notice(input, stagingDenied);
}
/** Only registered commands may consume their interaction IDs. */
export async function dispatch(
  input: Interaction,
  registry: readonly SlashCommand[],
  config: Settings,
  ledger: Writer,
  read: DiscordReader = discordRead,
): Promise<void> {
  if (!input.isChatInputCommand()) return;
  const parent = input.channel?.isThread() ? input.channel.parentId : input.channelId;
  if (!parent || !admitted(input, config, parent) || !fresh(input)) return;
  const command = registry.find((item) => item.builder.name === input.commandName);
  if (!command) return;
  if (!(await ledger.cas("command:" + input.id, undefined, "claimed", 86_400)) || !fresh(input))
    return;
  if (!canUseBot(config, input.user.id)) {
    await notice(input, stagingDenied);
    return;
  }
  // A private acknowledgement reserves the reply while Discord verifies current access.
  const role = requirement(input, command.builder.name);
  const deferred = input.isChatInputCommand() && role !== "member";
  if (deferred) {
    const ack = await Result.tryPromise(() => input.deferReply({ flags: MessageFlags.Ephemeral }));
    if (Result.isError(ack)) {
      console.warn("Discord command acknowledgement unconfirmed", command.builder.name);
      return;
    }
  }
  const allowed = permission(input, role, config, parent, read);
  const authorized = await allowed();
  if (deferred ? !(await ledger.renew()) : !fresh(input)) return;
  if (!authorized) {
    await notice(input, "I can’t verify permission for that command here.");
    return;
  }
  const runtime = { renew: async () => (await allowed()) && ledger.renew() };
  const done = await Result.tryPromise(() => command.execute(input, runtime));
  if (Result.isError(done) || (done.value && Result.isError(done.value))) {
    console.warn("Discord command outcome unconfirmed", command.builder.name);
    if (await ledger.renew())
      await notice(
        input,
        "I couldn't confirm the result. Check the current state before retrying.",
      );
  }
}
