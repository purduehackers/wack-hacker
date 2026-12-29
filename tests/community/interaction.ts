/** @fileoverview Use Discord's interaction parser and isolated permission reads without a network connection. */
import { expect } from "bun:test";

import { panic, Result } from "better-result";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  AutocompleteInteraction,
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  ComponentType,
  InteractionType,
  SlashCommandBuilder,
  SnowflakeUtil,
} from "discord.js";

import { DISCORD_IDS } from "../../community/core/discord/index.ts";
import type { SlashCommand } from "../../community/framework/commands.ts";
import { dispatch } from "../../community/framework/dispatch.ts";
import type { Settings } from "../../community/settings.ts";
import { guildId, organizerRole } from "../../shared/discord-members.ts";
import { bot, pilot } from "./fixture.ts";

const { owner, parent, thread } = pilot;
const admin = DISCORD_IDS.roles.ADMIN;
export const config: Settings = {
  DISCORD_BOT_CLIENT_ID: bot,
  DISCORD_BOT_TOKEN: "fixture",
  DISCORD_CHANNEL_IDS: [parent],
  ORGANIZER_CHANNEL_IDS: [parent],
  REDIS_URL: "redis://127.0.0.1:6379",
  COMMUNITY_PERMISSIONS: {
    [parent]: ["organization.read", "organization.write", "public.read", "public.create"],
  },
};

const environment = {
  DISCORD_BOT_CLIENT_ID: bot,
  DISCORD_BOT_TOKEN: config.DISCORD_BOT_TOKEN,
  REDIS_URL: config.REDIS_URL,
  DISCORD_CHANNEL_IDS: parent,
  ORGANIZER_CHANNEL_IDS: parent,
  COMMUNITY_CHANNEL_IDS: parent,
  COMMUNITY_ORGANIZER_CHANNEL_IDS: parent,
  COMMUNITY_CHANNEL_MODES: "{}",
  COMMUNITY_PERMISSIONS: JSON.stringify(config.COMMUNITY_PERMISSIONS),
};

interface Example {
  source?: "autocomplete" | "button";
  target?: string;
  parentId?: string;
  age?: number;
  author?: string;
  customId?: string;
}

function parse(
  client: Client<true>,
  replies: unknown[],
  defer: (id: string, payload: unknown) => void,
) {
  return function (name: string, example: Example = {}) {
    const id = SnowflakeUtil.generate({ timestamp: Date.now() - (example.age ?? 0) }).toString();
    const channelId = example.parentId ? thread : parent;
    const button = example.source === "button";
    const auto = example.source === "autocomplete";
    const kind = button
      ? ButtonInteraction
      : auto
        ? AutocompleteInteraction
        : ChatInputCommandInteraction;
    const payload = {
      type: button
        ? InteractionType.MessageComponent
        : auto
          ? InteractionType.ApplicationCommandAutocomplete
          : InteractionType.ApplicationCommand,
      entitlements: [],
      authorizing_integration_owners: { 0: guildId },
      channel: { id: channelId },
      guild_id: guildId,
      application_id: bot,
      id,
      member: {
        user: { id: owner, bot: false, username: "caller" },
        roles: [admin, organizerRole],
      },
      data: {
        type: ApplicationCommandType.ChatInput,
        name,
        component_type: ComponentType.Button,
        custom_id: example.customId ?? name + ":one",
        options: example.target
          ? [{ name: "user", type: ApplicationCommandOptionType.User, value: example.target }]
          : [],
      },
      message: {
        author: { id: example.author ?? bot, bot: true, username: "app" },
        id,
        channel_id: channelId,
        guild_id: guildId,
      },
    };
    const item = Reflect.construct(kind, [client, payload]);
    if (!(
      item instanceof ButtonInteraction ||
      item instanceof ChatInputCommandInteraction ||
      item instanceof AutocompleteInteraction
    ))
      return panic("Malformed interaction");
    Object.defineProperty(item, "channel", {
      value: {
        id: channelId,
        parentId: example.parentId,
        guildId,
        type: example.parentId ? ChannelType.PublicThread : ChannelType.GuildText,
        isThread: () => !!example.parentId,
        isDMBased: () => false,
      },
    });
    const respond = async (message: unknown) => {
      replies.push(message);
    };
    Object.assign(item, {
      reply: respond,
      followUp: respond,
      respond,
      editReply: respond,
      async deferReply(payload: unknown) {
        defer(id, payload);
        Object.assign(item, { deferred: true, ephemeral: true });
      },
    });
    return item;
  };
}

/** No Discord requests leave this parser. */
export function fixture() {
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, environment);
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: bot } });
  const replies: unknown[] = [];
  const calls: string[] = [];
  const claims = new Set<string>();
  const roles: string[] = [organizerRole];
  const state = { active: true, private: true };
  const registry = [
    "ping",
    "badge",
    "privacy",
    "commit-overflow",
    "phack",
    "hack-night",
    "image-drop",
  ].map((name): SlashCommand => ({
    builder: new SlashCommandBuilder().setName(name),
    async execute() {
      calls.push(name);
      return Result.ok();
    },
    async button() {
      calls.push(name + " button");
    },
    async autocomplete() {
      calls.push(name + " autocomplete");
      return Result.ok();
    },
  }));
  const ledger = {
    async renew() {
      return state.active;
    },
    async cas(key: string, before: string | undefined, _value: string, ttl: number) {
      expect(before).toBeUndefined();
      expect(ttl).toBe(86_400);
      if (!state.active || claims.has(key)) return false;
      claims.add(key);
      return true;
    },
  };
  async function read(path: string) {
    if (path === "/users/@me") return { id: bot, bot: true };
    if (path.endsWith("/roles"))
      return [guildId, admin, organizerRole].map((id) => ({ id, permissions: "1024" }));
    if (path.endsWith("/members/" + owner)) return { user: { id: owner }, roles };
    if (path === "/channels/" + thread)
      return { id: thread, parent_id: parent, guild_id: guildId, type: 11 };
    return {
      id: parent,
      guild_id: guildId,
      type: 0,
      permission_overwrites: [
        { id: guildId, type: 0, allow: "0", deny: state.private ? "1024" : "0" },
        { id: organizerRole, type: 0, allow: "1024", deny: "0" },
      ],
    };
  }

  const acknowledgements: unknown[] = [];
  const entry = parse(client, replies, (id, payload) => {
    acknowledgements.push({ claimed: claims.has("command:" + id), payload });
  });
  return {
    client,
    acknowledgements,
    ledger,
    roles,
    state,
    registry,
    claims,
    calls,
    replies,
    entry,
    read,
    run: (input: ReturnType<typeof entry>, settings = config) =>
      dispatch(input, registry, settings, ledger, read),
    async [Symbol.asyncDispose]() {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await client.destroy();
    },
  };
}
