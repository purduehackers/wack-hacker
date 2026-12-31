/** @fileoverview Route community events in the bot’s approved channels. */

import { addressed } from "@wack/discord/access.ts";
import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { includesChannel } from "@wack/discord/ids.ts";
import { guildId, organizerAudience } from "@wack/discord/members.ts";
import { canUseBot } from "@wack/discord/staging.ts";
import type { KnownError } from "@wack/io/errors.ts";
import { Result } from "better-result";
import {
  ChannelType,
  Events,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  PermissionFlagsBits,
  type Client,
  type ClientEvents,
  type Message,
} from "discord.js";

import type { Ledger } from "../coordination.ts";
import type { Tasks } from "../lifecycle.ts";
import type { Settings } from "../settings.ts";
import { instrument, type Reporter } from "../utils/result/observe.ts";

type EventKind =
  | "threadCreate"
  | "threadDelete"
  | "message"
  | "messageUpdate"
  | "messageDelete"
  | "reactionAdd"
  | "reactionRemove"
  | "scheduledEventUserAdd";

interface EventContext {
  readonly client: Client<true>;
  readonly botUserId: string;
  /** Handlers can skip messages that address this bot directly. */
  readonly isBotMention: boolean;
  readonly renew: () => Promise<boolean>;
}

export type ReactorLike = ClientEvents[Events.MessageReactionAdd][1];

interface EventPayloads {
  threadCreate: ClientEvents[Events.ThreadCreate][0];
  threadDelete: ClientEvents[Events.ThreadDelete][0];
  message: ClientEvents[Events.MessageCreate][0];
  messageUpdate: {
    previous: ClientEvents[Events.MessageUpdate][0];
    message: ClientEvents[Events.MessageUpdate][1];
    receivedAt: number;
  };
  messageDelete: ClientEvents[Events.MessageDelete][0];
  reactionAdd: {
    readonly reaction: ClientEvents[Events.MessageReactionAdd][0];
    readonly user: ClientEvents[Events.MessageReactionAdd][1];
  };
  reactionRemove: {
    readonly reaction: ClientEvents[Events.MessageReactionRemove][0];
    readonly user: ClientEvents[Events.MessageReactionRemove][1];
  };
  scheduledEventUserAdd: {
    readonly event: ClientEvents[Events.GuildScheduledEventUserAdd][0];
    readonly user: ClientEvents[Events.GuildScheduledEventUserAdd][1];
  };
}

/** Handlers sharing a payload shape can dispatch together. */
interface RoutedEventHandler<P> {
  /** Used in logs and metric dimensions. */
  readonly name: string;
  readonly kind: EventKind;
  /** Check eligibility before the handler consumes a claim. */
  readonly matches?: (payload: P) => boolean;
  /**
   * A stable identity for this occurrence, or undefined to skip deduplication.
   * Scoped per handler so two handlers on the same event do not evict each other.
   */
  readonly dedupKey?: (payload: P) => string | undefined;
  readonly handle: (payload: P, context: EventContext) => Promise<Result<void, KnownError>>;
}

interface EventHandler<K extends EventKind = EventKind> extends RoutedEventHandler<
  EventPayloads[K]
> {
  readonly kind: K;
}

/**
 * Map each kind to its own handler so TypeScript can narrow the payload
 * when the registry checks the kind.
 */
export type AnyEventHandler = { [K in EventKind]: EventHandler<K> }[EventKind];

/** Identity, but it pins the payload type to the declared kind. */
export function defineEvent<K extends EventKind>(handler: EventHandler<K>): EventHandler<K> {
  return handler;
}

/**
 * Claims a key for the first caller and rejects later ones.
 *
 * Declared here and injected rather than importing Redis directly, so the
 * router itself carries no dependency on a store being reachable.
 */
export interface Deduplicator {
  /** True when this caller is the first to claim the key. */
  readonly claim: (key: string) => Promise<boolean>;
}

interface RouterDeps {
  readonly config: Settings;
  readonly tasks: Pick<Tasks, "track" | "draining">;
  readonly ledger: Pick<Ledger, "renew">;
  readonly handlers: readonly AnyEventHandler[];
  readonly reporter: Reporter;
  readonly dedup: Deduplicator;
}

function buildRegistry(declared: readonly AnyEventHandler[]) {
  return {
    threadCreate: declared.filter((handler) => handler.kind === "threadCreate"),
    threadDelete: declared.filter((handler) => handler.kind === "threadDelete"),
    message: declared.filter((handler) => handler.kind === "message"),
    messageUpdate: declared.filter((handler) => handler.kind === "messageUpdate"),
    messageDelete: declared.filter((handler) => handler.kind === "messageDelete"),
    reactionAdd: declared.filter((handler) => handler.kind === "reactionAdd"),
    reactionRemove: declared.filter((handler) => handler.kind === "reactionRemove"),
    scheduledEventUserAdd: declared.filter((handler) => handler.kind === "scheduledEventUserAdd"),
  };
}

interface Room {
  type: ChannelType;
  id: string;
  guildId?: string;
  parentId?: string | null;
}

function active(config: Settings, parent: string) {
  return includesChannel(config.DISCORD_CHANNEL_IDS, parent);
}

/** A formerly public channel can become private before a queued event arrives. */
export async function permitted(client: Client<true>, parent: string, config: Settings) {
  if (!active(config, parent) || client.user.id !== config.DISCORD_BOT_CLIENT_ID) return false;
  const result = await Result.tryPromise(() => client.channels.fetch(parent, { force: true }));
  if (Result.isError(result)) return false;
  const room = result.value;
  if (
    !room ||
    room.id !== parent ||
    (room.type !== ChannelType.GuildText && room.type !== ChannelType.GuildForum) ||
    room.guildId !== guildId
  )
    return false;
  const view = PermissionFlagsBits.ViewChannel;
  const visible = room.permissionsFor(room.guild.roles.everyone).has(view);
  const moderation =
    config.DISCORD_CHANNEL_IDS.includes("*") && parent === DISCORD_IDS.channels.COMMUNITY;
  if (!moderation && !config.ORGANIZER_CHANNEL_IDS.includes(parent)) return visible;
  if (visible) return false;
  const roster = await Result.tryPromise(() => room.guild.roles.fetch());
  if (Result.isError(roster)) return false;
  const grants = room.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
    id,
    type,
    allow: allow.bitfield,
    deny: deny.bitfield,
  }));
  return organizerAudience(
    grants,
    roster.value.map((role) => ({
      id: role.id,
      permissions: role.permissions.bitfield,
      tags: { bot_id: role.tags?.botId },
    })),
    client.user.id,
    parent,
    config.DISCORD_BOT_CLIENT_ID,
  );
}

async function runAll<P>(
  bucket: readonly RoutedEventHandler<P>[],
  payload: P,
  context: EventContext,
  deps: RouterDeps,
) {
  const results = await Promise.allSettled(
    bucket.map(async (handler) => {
      if (handler.matches && !handler.matches(payload)) return;
      const key = handler.dedupKey?.(payload);
      if (key !== undefined && !(await deps.dedup.claim(handler.name + ":" + key))) return;
      if (!(await context.renew())) return;
      await instrument("event." + handler.kind + "." + handler.name, deps.reporter, async () => {
        const result = await Result.tryPromise(() => handler.handle(payload, context));
        return Result.flatten(result);
      });
    }),
  );
  for (const outcome of results)
    if (outcome.status === "rejected")
      deps.reporter.captureDefect(outcome.reason, { op: "event.dispatch" });
}

async function actorOf(user: ReactorLike) {
  return user.partial ? Result.tryPromise(() => user.fetch()) : Result.ok(user);
}

/** Event subscriptions apply to the guild, independent of Discord channel routing. */
function calendar(
  context: EventContext,
  handlers: readonly EventHandler<"scheduledEventUserAdd">[],
  deps: RouterDeps,
) {
  const { client } = context;
  const { tasks } = deps;
  client.on(Events.GuildScheduledEventUserAdd, (event, user) => {
    if (
      client.user.id !== deps.config.DISCORD_BOT_CLIENT_ID ||
      !handlers.length ||
      event.guildId !== guildId ||
      !canUseBot(deps.config, user.id) ||
      user.bot
    )
      return;
    void tasks.track(async () => {
      const loaded = event.partial
        ? await Result.tryPromise(() => event.fetch())
        : Result.ok(event);
      if (Result.isError(loaded)) return;
      const full = loaded.value;
      if (
        full.id !== event.id ||
        full.guildId !== guildId ||
        full.entityType !== GuildScheduledEventEntityType.External ||
        full.channelId ||
        full.privacyLevel !== GuildScheduledEventPrivacyLevel.GuildOnly
      )
        return;
      const resolved = await actorOf(user);
      if (Result.isError(resolved)) return;
      const actor = resolved.value;
      if (actor.id === user.id && !actor.bot)
        await runAll(handlers, { event: full, user: actor }, context, deps);
    });
  });
}

function speaker(message: Message, context: EventContext) {
  return {
    ...context,
    isBotMention: addressed(
      message.content,
      context.botUserId,
      message.mentions.users.has(context.botUserId),
      message.mentions.repliedUser?.id,
    ),
  };
}

/** The bot's own green markers can update Commit Overflow records. */
function ownMarker({ emoji }: EventPayloads["reactionAdd"]["reaction"]) {
  return emoji.id === "1054579874616066068" || (!emoji.id && emoji.name === "🟩");
}

/** Ignore other bots and verify visibility before routing each Discord event. */
export function attachEventRouter(client: Client<true>, deps: RouterDeps): void {
  const { config, tasks } = deps;
  const botUserId = client.user.id;
  const registry = buildRegistry(deps.handlers);
  const current = () =>
    !tasks.draining && client.user.id === botUserId && botUserId === config.DISCORD_BOT_CLIENT_ID;
  const renew = async () => current() && (await deps.ledger.renew()) && current();
  const context = { client, botUserId, renew, isBotMention: false };
  function scoped(room: Room, work: () => Promise<void>) {
    if (!current() || room?.guildId !== guildId) return;
    const parent =
      room.type === ChannelType.GuildText
        ? room.id
        : room.type === ChannelType.PublicThread
          ? room.parentId
          : undefined;
    if (!parent || !active(config, parent)) return;
    void tasks.track(async () => {
      if (await permitted(client, parent, config)) await work();
    });
  }
  client.on(Events.MessageCreate, (message) => {
    if (message.author.bot || message.webhookId || message.guildId !== guildId) return;
    if (!canUseBot(config, message.author.id)) return;
    scoped(message.channel, () =>
      runAll(registry.message, message, speaker(message, context), deps),
    );
  });
  let lastUpdateTime = 0;
  client.on(Events.MessageUpdate, (previous, updated) => {
    if (updated.guildId !== guildId || updated.author?.bot || updated.webhookId) return;
    const receivedAt = Math.max(Date.now(), lastUpdateTime + 1);
    lastUpdateTime = receivedAt;
    scoped(updated.channel, async () => {
      const loaded = updated.partial
        ? await Result.tryPromise(() => updated.fetch())
        : Result.ok(updated);
      if (Result.isError(loaded)) return;
      const message = loaded.value;
      if (
        message.author.bot ||
        !canUseBot(config, message.author.id) ||
        message.webhookId ||
        message.guildId !== guildId ||
        message.channelId !== updated.channelId ||
        message.id !== updated.id
      )
        return;
      await runAll(
        registry.messageUpdate,
        { previous, message, receivedAt },
        speaker(message, context),
        deps,
      );
    });
  });
  client.on(Events.MessageDelete, (message) => {
    if (message.guildId !== guildId || message.author?.bot || message.webhookId) return;
    if (!canUseBot(config, message.author?.id)) return;
    scoped(message.channel, () => runAll(registry.messageDelete, message, context, deps));
  });

  const reactionEvent =
    (kind: "reactionAdd" | "reactionRemove") =>
    (reaction: EventPayloads["reactionAdd"]["reaction"], user: ReactorLike) => {
      if (reaction.message.guildId !== guildId) return;
      const own = user.id === botUserId;
      if (own && !ownMarker(reaction)) return;
      if (!own && (user.bot || !canUseBot(config, user.id))) return;
      const bucket = own
        ? registry[kind].filter(
            (handler) =>
              handler.name ===
              (kind === "reactionAdd" ? "commit-overflow.mark" : "commit-overflow.unmark"),
          )
        : registry[kind];
      if (!bucket.length) return;
      scoped(reaction.message.channel, async () => {
        const resolved = await actorOf(user);
        if (Result.isError(resolved)) return;
        const actor = resolved.value;
        if (actor.id !== user.id || (actor.bot && !own)) return;
        await runAll(bucket, { reaction, user: actor }, context, deps);
      });
    };
  client.on(Events.MessageReactionAdd, reactionEvent("reactionAdd"));
  client.on(Events.MessageReactionRemove, reactionEvent("reactionRemove"));
  calendar(context, registry.scheduledEventUserAdd, deps);
  client.on(Events.ThreadCreate, (thread, created) => {
    if (created && canUseBot(config, thread.ownerId))
      scoped(thread, () => runAll(registry.threadCreate, thread, context, deps));
  });
  client.on(Events.ThreadDelete, (thread) => {
    if (!canUseBot(config, thread.ownerId)) return;
    scoped(thread, () => runAll(registry.threadDelete, thread, context, deps));
  });
}
