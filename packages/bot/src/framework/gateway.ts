/**
 * One Discord client receives interactions and gateway events.
 * All REST calls share its rate-limit manager.
 */

import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import { ActivityType, Client, Events, GatewayIntentBits, Partials } from "discord.js";

import { onShutdown } from "./lifecycle.ts";

interface GatewayDeps {
  readonly token: string;
  /** Reports gateway-level failures that are nobody's request. */
  readonly onError: (error: Error, context: { readonly op: string }) => void;
}

/** Include partials so users and events outside the local cache can trigger handlers. */
export function createClient(welcomeEnabled = false): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      // Privileged. Without it every message arrives with empty content.
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildScheduledEvents,
      ...(welcomeEnabled ? [GatewayIntentBits.GuildMembers, GatewayIntentBits.DirectMessages] : []),
    ],
    // An RSVP can reference an event or user the client never cached.
    partials: [
      Partials.Message,
      Partials.Reaction,
      Partials.Channel,
      Partials.GuildScheduledEvent,
      Partials.User,
      ...(welcomeEnabled ? [Partials.GuildMember] : []),
    ],
    presence: {
      activities: [{ name: "something eggz", type: ActivityType.Watching }],
      status: "online",
    },
  });
}

/**
 * Wait for the gateway to signal readiness before the health endpoint reports success.
 * A bad token fails startup.
 */
export async function connect(
  client: Client,
  deps: GatewayDeps,
): Promise<Result<Client<true>, Transient>> {
  // discord.js does not await its listeners, so an unhandled rejection inside
  // one is silently lost. Every gateway-level listener reports instead.
  client.on(Events.Error, (error) => deps.onError(error, { op: "gateway.client_error" }));
  client.on(Events.ShardError, (error) => deps.onError(error, { op: "gateway.shard_error" }));
  client.on(Events.ShardDisconnect, (event, shardId) => {
    console.warn(`gateway shard ${shardId} disconnected code=${event.code}`);
  });
  client.on(Events.ShardReconnecting, (shardId) => {
    console.warn(`gateway shard ${shardId} reconnecting`);
  });
  client.on(Events.ShardResume, (shardId, replayed) => {
    console.info(`gateway shard ${shardId} resumed replayed=${replayed}`);
  });

  onShutdown("gateway", async () => {
    await client.destroy();
  });

  const ready = new Promise<Client<true>>((resolve) => {
    client.once(Events.ClientReady, (readyClient) => resolve(readyClient));
  });

  return Result.tryPromise({
    try: async () => {
      await client.login(deps.token);
      return await ready;
    },
    catch: (cause) =>
      new Transient({
        operation: "gateway login",
        detail: messageOf(cause),
      }),
  });
}
