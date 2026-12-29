/** @fileoverview A Discord effect gets one attempt. Recovery looks for independent provider evidence. */
import { Result, type InferOk } from "better-result";
import {
  AuditLogEvent,
  ChannelType,
  type Client,
  DiscordAPIError,
  type GuildAuditLogsEntry,
  MessageFlags,
  PermissionFlagsBits as permission,
  RateLimitError,
  REST,
  type Role,
  Routes,
  type TextChannel,
} from "discord.js";
import { z } from "zod";

import { guildId, organizerAudience } from "../shared/access.ts";
import { runDiscord } from "../shared/discord-mcp.ts";
import { allowedRole, effect, type Effect, type EffectResult } from "../shared/effects.ts";
import { channelPolicy, discordId, organizerDestination } from "../shared/policy.ts";
import {
  announcementNonce,
  observedAnnouncement,
  reserveAnnouncement,
} from "./announcement-receipts.ts";

type Authorize = () => Promise<boolean>;
type Grant = Extract<Effect, { kind: "grant" | "revoke" }>;
const failed = { status: "failed" } as const;
const uncertain = { status: "unknown" } as const;
const message = z.object({
  id: discordId,
  guild_id: z.literal(guildId).optional(),
  type: z.literal(0).optional(),
  channel_id: discordId,
  author: z.object({ id: discordId, bot: z.literal(true) }),
  content: z.string(),
  nonce: z.string().nullish(),
  webhook_id: z.never().nullish(),
  message_reference: z.never().nullish(),
  edited_timestamp: z.never().nullish(),
});
const updated = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  type: z.literal(ChannelType.GuildText),
  topic: z.string(),
});

function confirmed(providerReceipt: string): EffectResult {
  return { status: "confirmed", providerReceipt };
}

function enabled(client: Client<true>, parent: string) {
  return (
    client.user.id === process.env.DISCORD_BOT_CLIENT_ID &&
    organizerDestination(parent) &&
    channelPolicy(parent, undefined, true).capabilities.includes("organization.write")
  );
}

function privateRoom(room: TextChannel, bot: string, roles: ReadonlyMap<string, Role>) {
  return organizerAudience(
    room.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
      id,
      type,
      allow: allow.bitfield,
      deny: deny.bitfield,
    })),
    Array.from(roles.values(), (entry) => ({
      id: entry.id,
      permissions: entry.permissions.bitfield,
      ...(entry.tags?.botId && { tags: { bot_id: entry.tags.botId } }),
    })),
    bot,
    room.id,
  );
}

async function destination(client: Client<true>, parent: string, id: string) {
  return Result.tryPromise(async () => {
    if (!/^[a-f0-9]{64}$/u.test(id) || !enabled(client, parent)) return "denied" as const;
    const room = await client.channels.fetch(parent, { force: true });
    if (room?.id !== parent || room.type !== ChannelType.GuildText || room.guildId !== guildId)
      return "denied" as const;
    const [roles, bot] = await Promise.all([
      room.guild.roles.fetch(),
      room.guild.members.fetchMe({ force: true }),
    ]);
    if (
      bot.id !== client.user.id ||
      !bot.user.bot ||
      !roles.has(guildId) ||
      !bot.roles.cache.every((role) => roles.has(role.id)) ||
      !privateRoom(room, bot.id, roles)
    )
      return "denied" as const;
    if (!room.permissionsFor(bot).has(permission.ViewChannel)) return "denied" as const;
    return { room, bot, roles };
  });
}

type Destination = Exclude<InferOk<Awaited<ReturnType<typeof destination>>>, "denied">;

function cosmetic({ bot, roles }: Destination, roleId: string) {
  const role = roles.get(roleId);
  return (
    allowedRole(roleId) &&
    !!role &&
    !role.managed &&
    role.permissions.bitfield === 0n &&
    bot.permissions.has(permission.ManageRoles) &&
    role.editable
  );
}

/** A role with no guild permissions can still unlock a private channel through an overwrite. */
async function grantable(
  scope: Destination,
  { roleId, memberId, kind }: Grant,
  authorize: Authorize,
) {
  if (!cosmetic(scope, roleId)) return false;
  const { room } = scope;
  const checked = await Result.tryPromise(() =>
    Promise.all([
      room.guild.channels.fetch(),
      room.guild.members.fetch({ user: memberId, force: true }),
    ]),
  );
  if (Result.isError(checked)) return false;
  const [channels, member] = checked.value;
  return (
    (await authorize()) &&
    cosmetic(scope, roleId) &&
    member.id === memberId &&
    !member.user.bot &&
    !member.pending &&
    member.manageable &&
    member.roles.cache.has(roleId) === (kind === "revoke") &&
    channels.has(room.id) &&
    channels.every((channel) => !!channel && !channel.permissionOverwrites.cache.has(roleId))
  );
}

function receipt(
  raw: unknown,
  room: TextChannel,
  content: string,
  id: string,
  witnessedId?: string,
) {
  const post = message.safeParse(raw).data;
  if (
    post?.channel_id === room.id &&
    post.author.id === room.client.user.id &&
    (witnessedId === undefined || post.id === witnessedId) &&
    (post.nonce === announcementNonce(id) ||
      (witnessedId === post.id && post.nonce == undefined)) &&
    post.content === content
  )
    return confirmed("discord:message:" + post.id);
  return uncertain;
}

/** The default Discord REST client can replay a write after a timeout or a server error. */
function writer(client: Client<true>) {
  return new REST({
    retries: 0,
    timeout: 5000,
    rejectOnRateLimit: () => true,
    handlerSweepInterval: 0,
    hashSweepInterval: 0,
    makeRequest: (url, options) =>
      client.rest.options.makeRequest(url, { ...options, redirect: "error" }),
  }).setToken(client.token);
}

async function dispatch(room: TextChannel, action: Effect, id: string): Promise<EffectResult> {
  if (action.kind === "announce") {
    // MCP send_message cannot enforce a nonce for a recoverable announcement.
    const result = await writer(room.client).post(Routes.channelMessages(room.id), {
      body: {
        content: action.content,
        nonce: announcementNonce(id),
        enforce_nonce: true,
        flags: MessageFlags.SuppressNotifications | MessageFlags.SuppressEmbeds,
        allowed_mentions: { parse: [], replied_user: false },
      },
    });
    return receipt(result, room, action.content, id);
  }
  const reason = "Wack action " + id;
  const signal = AbortSignal.timeout(8000);
  if (action.kind === "topic") {
    const result = await runDiscord(
      "edit_channel",
      { channel_id: room.id, topic: action.topic, reason },
      signal,
    );
    if (Result.isError(result)) return uncertain;
    const channel = updated.safeParse(result.value.channel).data;
    return channel?.id === room.id && channel.topic === action.topic
      ? confirmed("discord:topic:" + room.id + ":" + id)
      : uncertain;
  }
  const { memberId, roleId } = action;
  const result = await runDiscord(
    action.kind === "grant" ? "assign_role" : "remove_role",
    { guild_id: guildId, user_id: memberId, role_id: roleId, reason },
    signal,
  );
  return Result.isOk(result) && z.literal(true).safeParse(result.value.success).success
    ? confirmed("discord:" + action.kind + ":" + memberId + ":" + roleId + ":" + id)
    : uncertain;
}

/** The caller reserves the action before this entry point and renews the lease at dispatch. */
export async function perform(
  client: Client<true>,
  parent: string,
  input: Effect,
  id: string,
  authorize: Authorize,
): Promise<EffectResult> {
  const action = effect.safeParse(input).data;
  if (!action) return failed;
  const scope = await destination(client, parent, id);
  if (Result.isError(scope) || scope.value === "denied") return failed;
  const destinationScope = scope.value;
  const { room, bot, roles } = destinationScope;
  const granted = await Result.tryPromise(async () => {
    if (
      action.kind === "announce" &&
      !(await reserveAnnouncement(client, parent, action.content, id))
    )
      return false;
    const allowed =
      "roleId" in action ? await grantable(destinationScope, action, authorize) : await authorize();
    if (!allowed || !enabled(client, parent) || !privateRoom(room, bot.id, roles)) return false;
    const permissions = room.permissionsFor(bot);
    if (!permissions.has(permission.ViewChannel)) return false;
    if (action.kind === "announce") return permissions.has(permission.SendMessages);
    return (
      "roleId" in action ||
      (permissions.has(permission.ManageChannels) && (room.topic ?? "") === action.previous)
    );
  });
  if (Result.isError(granted) || !granted.value) return failed;
  const sent = await Result.tryPromise(() => dispatch(room, action, id));
  if (Result.isOk(sent)) return sent.value;
  const { cause } = sent.error;
  if (
    cause instanceof RateLimitError ||
    (cause instanceof DiscordAPIError && [400, 401, 403, 404].includes(cause.status))
  )
    return failed;
  return uncertain;
}

function recorded(entry: GuildAuditLogsEntry, action: Exclude<Effect, { kind: "announce" }>) {
  if (action.kind === "topic")
    return entry.changes.some(
      (change) =>
        change.key === "topic" &&
        change.new === action.topic &&
        (change.old ?? "") === action.previous,
    );
  return entry.changes.some(
    (change) =>
      change.key === (action.kind === "grant" ? "$add" : "$remove") &&
      change.new?.some((role) => role.id === action.roleId),
  );
}

async function findAnnouncement(
  room: TextChannel,
  content: string,
  id: string,
  authorize: Authorize,
) {
  const { client } = room;
  const seen = await observedAnnouncement(client, room.id, content, id);
  if (seen.messageId) {
    const post = await client.rest.get(Routes.channelMessage(room.id, seen.messageId));
    return (await authorize()) ? receipt(post, room, content, id, seen.messageId) : uncertain;
  }
  const history = await client.rest.get(Routes.channelMessages(room.id), {
    query: new URLSearchParams({ limit: "100" }),
  });
  if (!Array.isArray(history)) return uncertain;
  for (const post of history) {
    const match = receipt(post, room, content, id);
    if (match.status === "confirmed" && (await authorize())) return match;
  }
  return uncertain;
}

/** Matching text or current membership alone cannot prove who made an earlier change. */
export async function reconcile(
  client: Client<true>,
  parent: string,
  input: Effect,
  id: string,
  authorize: Authorize,
): Promise<EffectResult> {
  const action = effect.safeParse(input).data;
  if (!action) return uncertain;
  const result = await Result.tryPromise(async () => {
    const scope = await destination(client, parent, id);
    if (Result.isError(scope) || scope.value === "denied" || !(await authorize())) return uncertain;
    const { room, bot, roles } = scope.value;
    if (!enabled(client, parent) || !privateRoom(room, bot.id, roles)) return uncertain;
    const permissions = room.permissionsFor(bot);
    if (!permissions.has(permission.ViewChannel)) return uncertain;
    if (action.kind === "announce") {
      if (!permissions.has(permission.ReadMessageHistory)) return uncertain;
      return findAnnouncement(room, action.content, id, authorize);
    }
    if (!bot.permissions.has(permission.ViewAuditLog)) return uncertain;
    const type =
      action.kind === "topic" ? AuditLogEvent.ChannelUpdate : AuditLogEvent.MemberRoleUpdate;
    const target = action.kind === "topic" ? parent : action.memberId;
    const logs = await room.guild.fetchAuditLogs({ type, user: bot.id, limit: 100 });
    const entry = logs.entries.find(
      (item) =>
        item.executorId === bot.id &&
        item.action === type &&
        item.targetId === target &&
        item.reason === "Wack action " + id &&
        discordId.safeParse(item.id).success &&
        recorded(item, action),
    );
    return entry ? confirmed("discord:audit:" + entry.id) : uncertain;
  });
  return Result.isOk(result) ? result.value : uncertain;
}
