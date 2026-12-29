/** @fileoverview The community bot binds command authority to an interaction and the current writer lease. */

import { Result } from "better-result";
import {
  ChannelType,
  MessageFlags,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
} from "discord.js";
import { z } from "zod";

import { DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { includesChannel } from "../../shared/discord-ids.ts";
import {
  discordRead,
  guildId,
  recheckMember,
  type DiscordReader,
} from "../../shared/discord-members.ts";
import type { Ledger } from "../coordination.ts";
import { modes } from "../features.ts";
import {
  channelPolicy,
  discordId,
  recheckOrganizer,
  settings,
  type Settings,
} from "../settings.ts";
import type { CommandRuntime, SlashCommand } from "./commands.ts";

type Entry = ChatInputCommandInteraction | AutocompleteInteraction | ButtonInteraction;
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
    includesChannel(config.DISCORD_CHANNEL_IDS, parent) &&
    modes(config.COMMUNITY_CHANNEL_MODES, parent).commands === "live"
  );
}

function requirement(input: Entry, command: string) {
  if (command === "ping" || command === "privacy" || command === "badge") return "member";
  if (command === "commit-overflow" && input.isChatInputCommand()) {
    const target = input.options.get("user");
    return !target || target.value === input.user.id ? "member" : "admin";
  }
  return input.isAutocomplete() ? "read" : "write";
}

/** A cached administrator role cannot authorize someone else's card after revocation. */
function administrator(read: DiscordReader, actor: string): DiscordReader {
  return async (path) => {
    const value = await read(path);
    if (path !== "/guilds/" + guildId + "/members/" + actor) return value;
    const member = freshMember.safeParse(value).data;
    return member?.roles.includes(DISCORD_IDS.roles.ADMIN) ? value : {};
  };
}

function permission(
  input: Entry,
  role: ReturnType<typeof requirement>,
  config: Settings,
  parent: string,
  read: DiscordReader,
) {
  return async () => {
    if (!admitted(input, config, parent)) return false;
    if (role === "member")
      return channelPolicy(parent, config).capabilities.includes("public.read");
    const member = { owner: input.user.id, parent, thread: input.channelId };
    if (config.DISCORD_CHANNEL_IDS.includes("*") && role !== "admin") {
      const verified: DiscordReader = async (path) => {
        const data = await read(path);
        if (path !== "/guilds/" + guildId + "/members/" + input.user.id) return data;
        const roles = freshMember.safeParse(data).data?.roles;
        return roles?.some(
          (id) => id === DISCORD_IDS.roles.ORGANIZER || id === DISCORD_IDS.roles.ADMIN,
        )
          ? data
          : {};
      };
      return recheckMember({ ...member, organizer: false }, verified);
    }
    const reader = role === "admin" ? administrator(read, input.user.id) : read;
    // Looking up a public project does not grant any organizer capability.
    if (role === "admin" && !config.ORGANIZER_CHANNEL_IDS.includes(parent)) {
      const current = () => {
        const active = settings.safeParse(process.env).data;
        return (
          !!active &&
          admitted(input, active, parent) &&
          !active.ORGANIZER_CHANNEL_IDS.includes(parent) &&
          channelPolicy(parent, active).capabilities.includes("public.read")
        );
      };
      return (
        channelPolicy(parent, config).capabilities.includes("public.read") &&
        current() &&
        (await recheckMember(
          { ...member, organizer: false, publicOnly: !config.DISCORD_CHANNEL_IDS.includes("*") },
          reader,
        )) &&
        current()
      );
    }
    return recheckOrganizer(
      config,
      member,
      role === "write" ? "organization.write" : "organization.read",
      reader,
    );
  };
}

/** The initial response must reach Discord within three seconds. Deferred responses have a separate lifetime. */
function fresh(input: Entry) {
  const age = Date.now() - input.createdTimestamp;
  return age >= -1000 && age < 3000;
}

async function notice(input: Entry, content: string) {
  if (input.isAutocomplete()) {
    if (!input.responded && fresh(input)) await input.respond([]);
    return;
  }
  if (input.replied) return;
  if (input.deferred && input.ephemeral) await input.editReply({ content });
  else if (input.deferred) await input.followUp({ content, flags: MessageFlags.Ephemeral });
  else if (fresh(input)) await input.reply({ content, flags: MessageFlags.Ephemeral });
}

async function invoke(input: Entry, command: SlashCommand, runtime: CommandRuntime) {
  if (input.isButton()) return command.button?.(input, runtime);
  if (input.isAutocomplete()) return command.autocomplete?.(input, runtime);
  return command.execute(input, runtime);
}

function matches(input: Entry, command: SlashCommand, config: Settings) {
  if (!input.isButton()) return command.builder.name === input.commandName;
  return (
    !!command.button &&
    input.message.author.id === config.DISCORD_BOT_CLIENT_ID &&
    input.message.channelId === input.channelId &&
    command.builder.name === input.customId.split(":", 1)[0]
  );
}

/** Only registered commands may consume their interaction IDs. */
export async function dispatch(
  input: Interaction,
  registry: readonly SlashCommand[],
  config: Settings,
  ledger: Writer,
  read: DiscordReader = discordRead,
): Promise<void> {
  if (!input.isChatInputCommand() && !input.isAutocomplete() && !input.isButton()) return;
  const parent = input.channel?.isThread() ? input.channel.parentId : input.channelId;
  if (!parent || !admitted(input, config, parent) || !fresh(input)) return;
  const command = registry.find((item) => matches(input, item, config));
  if (!command) return;
  if (!(await ledger.cas("command:" + input.id, undefined, "claimed", 86_400)) || !fresh(input))
    return;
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
  const done = await Result.tryPromise(() => invoke(input, command, runtime));
  if (Result.isError(done) || (done.value && Result.isError(done.value))) {
    console.warn("Discord command outcome unconfirmed", command.builder.name);
    if (await ledger.renew())
      await notice(
        input,
        "I couldn't confirm the result. Check the current state before retrying.",
      );
  }
}
