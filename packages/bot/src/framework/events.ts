/**
 * @fileoverview Route gateway events to independent handlers.
 *
 * Handlers claim event IDs to prevent duplicate effects during replays.
 * Mention handlers finish first so message handlers can yield to an active conversation.
 * Discord does not await listeners, so the router reports unexpected failures.
 *
 * Forward partial reactions as they arrive. A forced fetch can fail after message deletion.
 */

import type { KnownError } from "@repo/shared/errors";
import { instrument } from "@repo/shared/result/observe";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";
import { Events } from "discord.js";
import type { Client, ClientEvents } from "discord.js";

import { isBotMention, isReplyToBot } from "../utils/mention.ts";
import { traceOperation } from "./observability.ts";

/**
 * The router gives messages that address the bot a separate `mention` group
 * to control handler order.
 */
type EventKind =
  | "mention"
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
  /** True when this message also matched a mention handler. */
  readonly isBotMention: boolean;
}

export type ReactorLike = ClientEvents[Events.MessageReactionAdd][1];

interface EventPayloads {
  threadCreate: ClientEvents[Events.ThreadCreate][0];
  threadDelete: ClientEvents[Events.ThreadDelete][0];
  mention: ClientEvents[Events.MessageCreate][0];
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

/**
 * Routing depends on the payload type so one call can accept both
 * mention and message handlers. Each handler keeps its own kind.
 */
interface RoutedEventHandler<P> {
  /** Used in logs and metric dimensions. */
  readonly name: string;
  readonly kind: EventKind;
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
  readonly handlers: readonly AnyEventHandler[];
  readonly reporter: Reporter;
  readonly dedup: Deduplicator;
}

/** Handlers bucketed by kind, each bucket correctly typed. */
type Registry = { [K in EventKind]: EventHandler<K>[] };

function buildRegistry(declared: readonly AnyEventHandler[]): Registry {
  const registry: Registry = {
    mention: [],
    threadCreate: [],
    threadDelete: [],
    message: [],
    messageUpdate: [],
    messageDelete: [],
    reactionAdd: [],
    reactionRemove: [],
    scheduledEventUserAdd: [],
  };

  for (const handler of declared) {
    // Switching on the discriminant is what narrows each handler to its kind.
    switch (handler.kind) {
      case "threadCreate":
        registry.threadCreate.push(handler);
        break;
      case "threadDelete":
        registry.threadDelete.push(handler);
        break;
      case "mention":
        registry.mention.push(handler);
        break;
      case "message":
        registry.message.push(handler);
        break;
      case "messageUpdate":
        registry.messageUpdate.push(handler);
        break;
      case "messageDelete":
        registry.messageDelete.push(handler);
        break;
      case "reactionAdd":
        registry.reactionAdd.push(handler);
        break;
      case "reactionRemove":
        registry.reactionRemove.push(handler);
        break;
      case "scheduledEventUserAdd":
        registry.scheduledEventUserAdd.push(handler);
        break;
    }
  }

  return registry;
}

/**
 * Report handler failures here so one failure cannot block sibling handlers.
 */
async function runHandler<P>(
  handler: RoutedEventHandler<P>,
  payload: P,
  context: EventContext,
  deps: Pick<RouterDeps, "reporter" | "dedup">,
): Promise<void> {
  const key = handler.dedupKey?.(payload);
  if (key !== undefined) {
    const claimed = await deps.dedup.claim(`${handler.name}:${key}`);
    if (!claimed) return;
  }

  const op = `event.${handler.kind}.${handler.name}`;
  await traceOperation(
    op,
    () =>
      instrument(op, deps.reporter, () =>
        Result.tryPromise({
          try: () => handler.handle(payload, context),
          catch: (cause) => cause,
        }).then(Result.flatten),
      ),
    { "discord.event.kind": handler.kind, "discord.handler": handler.name },
  );
}

/** Runs every handler in a bucket concurrently. Siblings never block each other. */
async function runAll<P>(
  bucket: readonly RoutedEventHandler<P>[],
  payload: P,
  context: EventContext,
  deps: Pick<RouterDeps, "reporter" | "dedup">,
): Promise<void> {
  await Promise.all(bucket.map((handler) => runHandler(handler, payload, context, deps)));
}

/** Runs handler groups in declaration order while keeping siblings concurrent. */
async function runEventHandlerGroups<P>(
  handlerGroups: readonly (readonly RoutedEventHandler<P>[])[],
  payload: P,
  context: EventContext,
  deps: Pick<RouterDeps, "reporter" | "dedup">,
): Promise<void> {
  for (const group of handlerGroups) await runAll(group, payload, context, deps);
}

/** Attach listeners after login so each handler can identify the bot and its replies. */
export function attachEventRouter(client: Client<true>, deps: RouterDeps): void {
  const botUserId = client.user.id;
  const registry = buildRegistry(deps.handlers);

  const guard = (op: string, work: () => Promise<void>): void => {
    void Result.tryPromise(work).then((outcome) => {
      if (Result.isError(outcome)) deps.reporter.captureDefect(outcome.error.cause, { op });
    });
  };

  client.on(Events.MessageCreate, (message) => {
    // Welcome DMs must never reach guild mirrors, moderation or the thread agent.
    if (!message.guildId) return;
    guard("event.router.message", async () => {
      // Ignore bot messages before any handler can trigger a reply loop.
      if (message.author.bot) return;

      const addressed = isBotMention(message, botUserId) || isReplyToBot(message, botUserId);
      const context: EventContext = { client, botUserId, isBotMention: addressed };

      await runEventHandlerGroups(
        addressed ? [registry.mention, registry.message] : [registry.message],
        message,
        context,
        deps,
      );
    });
  });

  let lastUpdateTime = 0;
  client.on(Events.MessageUpdate, (previous, updated) => {
    if (!updated.guildId) return;
    const receivedAt = Math.max(Date.now(), lastUpdateTime + 1);
    lastUpdateTime = receivedAt;
    guard("event.router.messageUpdate", async () => {
      const loaded = updated.partial
        ? await Result.tryPromise(() => updated.fetch())
        : Result.ok(updated);
      if (Result.isError(loaded)) {
        deps.reporter.captureDefect(loaded.error.cause, { op: "event.router.messageUpdate" });
        return;
      }
      const message = loaded.value;
      if (message.author.bot) return;
      await runAll(
        registry.messageUpdate,
        { previous, message, receivedAt },
        {
          client,
          botUserId,
          isBotMention: isBotMention(message, botUserId) || isReplyToBot(message, botUserId),
        },
        deps,
      );
    });
  });

  const unaddressed: EventContext = { client, botUserId, isBotMention: false };
  client.on(Events.MessageDelete, (message) => {
    if (!message.guildId) return;
    guard("event.router.messageDelete", () =>
      runAll(registry.messageDelete, message, unaddressed, deps),
    );
  });

  client.on(Events.MessageReactionAdd, (reaction, user) => {
    guard("event.router.reactionAdd", async () => {
      if (user.bot) return;
      await runAll(registry.reactionAdd, { reaction, user }, unaddressed, deps);
    });
  });

  client.on(Events.MessageReactionRemove, (reaction, user) => {
    guard("event.router.reactionRemove", async () => {
      if (user.bot) return;
      await runAll(registry.reactionRemove, { reaction, user }, unaddressed, deps);
    });
  });

  client.on(Events.GuildScheduledEventUserAdd, (event, user) => {
    guard("event.router.scheduledEventUserAdd", async () => {
      if (user.bot) return;
      await runAll(registry.scheduledEventUserAdd, { event, user }, unaddressed, deps);
    });
  });

  client.on(Events.ThreadCreate, (thread, newlyCreated) => {
    if (!newlyCreated) return;
    guard("event.router.threadCreate", () =>
      runAll(registry.threadCreate, thread, unaddressed, deps),
    );
  });
  client.on(Events.ThreadDelete, (thread) => {
    guard("event.router.threadDelete", () =>
      runAll(registry.threadDelete, thread, unaddressed, deps),
    );
  });
}
