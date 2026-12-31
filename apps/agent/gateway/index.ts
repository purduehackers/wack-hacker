/** @fileoverview One Bun daemon holds the Discord connection and recovers unfinished replies. */

import { includesChannel } from "@wack/discord/ids.ts";
import { guildId, recheckMember } from "@wack/discord/members.ts";
import { canUseBot } from "@wack/discord/staging.ts";
import { Result } from "better-result";
import { RedisClient } from "bun";
import {
  type ButtonInteraction,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  Partials,
} from "discord.js";

import { revokeSource } from "../lib/memory/store.ts";
import { operation } from "../lib/wire.ts";
import { watchAnnouncements } from "./announcement-receipts.ts";
import { Discord } from "./discord.ts";
import { Ledger } from "./ledger.ts";
import { settings, type Settings } from "./settings.ts";
import { checkBinding, contact } from "./work.ts";

/** Stop intake first. A listener can still launch a background operation before it settles. */
export class GatewayDrain {
  readonly #closing = Promise.withResolvers<void>();
  readonly #active = new Set<Promise<unknown>>();
  #draining = false;

  get draining() {
    return this.#draining;
  }

  get shutdown() {
    return this.#closing.promise;
  }

  stop() {
    this.#draining = true;
    this.#closing.resolve();
  }

  async track(work: () => Promise<void>) {
    if (this.#draining) return;
    const task = Result.tryPromise(work);
    this.#active.add(task);
    const result = await task;
    this.#active.delete(task);
    if (Result.isError(result)) console.warn("Discord operation deferred");
  }

  /** One renewal covers this wait and leaves ten seconds of the daemon grace period for cleanup. */
  async drain(ledger: Ledger, gateway: Pick<Discord, "drain">, timeoutMs = 20_000) {
    this.stop();
    const deadline = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => deadline.resolve(false), timeoutMs);
    const settle = async () => {
      if (!(await ledger.renew())) return false;
      await Promise.allSettled(this.#active);
      await gateway.drain();
      return true;
    };
    const result = await Result.tryPromise(() => Promise.race([settle(), deadline.promise]));
    clearTimeout(timer);
    ledger.fence();
    return Result.isOk(result) && result.value;
  }
}

/** Edits invalidate the old quote. Recall independently verifies the source after an outage. */
function watchEvidence(
  client: Client<true>,
  config: Settings,
  ledger: Ledger,
  tasks: GatewayDrain,
) {
  const tracked = new Set(
    Object.entries(config.WACK_CHANNEL_POLICY ?? {})
      .filter(([, policy]) => policy.memory !== "ephemeral")
      .map(([id]) => id),
  );
  if (!tracked.size) return;
  async function invalidate(channel: string, source: string) {
    const room = client.channels.cache.get(channel);
    if (!room || room.isDMBased() || room.guildId !== guildId) return;
    const parent = room.isThread() ? room.parentId : room.id;
    if (parent && tracked.has(parent) && (await ledger.renew())) await revokeSource(source);
  }
  client.on(Events.MessageDelete, (message) =>
    tasks.track(() => invalidate(message.channelId, message.id)),
  );
  client.on(Events.MessageUpdate, (_, message) => {
    if (message.editedTimestamp) void tasks.track(() => invalidate(message.channelId, message.id));
  });
  client.on(Events.MessageBulkDelete, (batch) =>
    tasks.track(async () => {
      for (const message of batch.values()) await invalidate(message.channelId, message.id);
    }),
  );
}

/** Only approval cards belong to the conversational client. */
export function agentButton(input: Interaction): input is ButtonInteraction {
  return input.isButton() && input.customId.startsWith("wack:");
}

/** Index reaction feedback only for an acknowledged final Eve reply. */
function watchFeedback(
  client: Client<true>,
  config: Settings,
  ledger: Ledger,
  tasks: GatewayDrain,
) {
  client.on(Events.MessageReactionAdd, (reaction, user) =>
    tasks.track(async () => {
      const { message, emoji } = reaction;
      if (user.bot || message.guildId !== guildId || !emoji.name || !canUseBot(config, user.id))
        return;
      const raw = await ledger.read("feedback:" + message.id);
      if (!raw) return;
      const event = Result.try((): unknown => JSON.parse(raw));
      const task = operation.safeParse(event.unwrapOr({})).data;
      if (
        task?.action !== "finish" ||
        !canUseBot(config, task.owner) ||
        task.thread !== message.channelId ||
        !includesChannel(config.DISCORD_CHANNEL_IDS, task.parent)
      )
        return;
      if (
        !(await ledger.cas(
          ["feedback", message.id, user.id, emoji.id ?? emoji.name].join(":"),
          undefined,
          "1",
          7 * 24 * 60 * 60,
        ))
      )
        return;
      const sentiment = ["👍", "❤️", "🔥", "💯", "✅"].includes(emoji.name)
        ? "positive"
        : ["👎", "❌"].includes(emoji.name)
          ? "negative"
          : "unknown";
      console.info("ai.feedback", {
        sentiment,
        emoji: emoji.name,
        session: task.session,
        turn: task.turn,
        user: user.id,
        message: message.id,
      });
      if (emoji.name !== "✅" || emoji.id) return;
      const allowed = await recheckMember({
        owner: user.id,
        parent: task.parent,
        thread: task.thread,
        organizer: false,
        review: user.id !== task.owner,
      });
      if (allowed && (await ledger.renew())) await contact(config, task);
    }),
  );
}

async function listen(client: Client<true>, config: Settings, ledger: Ledger, tasks: GatewayDrain) {
  const gateway = new Discord(client, config, ledger);
  watchAnnouncements(client, ledger, tasks);
  const onEvent = () => tasks.track(() => gateway.providerEvent());
  client.on(Events.GuildScheduledEventCreate, onEvent);
  client.on(Events.GuildScheduledEventUpdate, onEvent);
  client.on(Events.GuildScheduledEventDelete, onEvent);
  watchEvidence(client, config, ledger, tasks);
  watchFeedback(client, config, ledger, tasks);
  console.info("Discord ready", {
    bot: client.user.id,
    channels: config.DISCORD_CHANNEL_IDS.length,
    exa: Boolean(process.env.EXA_API_KEY?.trim()),
  });
  void tasks.track(async () => {
    if (await checkBinding(config)) console.info("Eve binding verified");
    else console.warn("Eve binding check failed");
  });
  let pending = true;
  client.on(Events.InteractionCreate, (interaction) => {
    if (!agentButton(interaction)) return;
    void tasks.track(async () => {
      await gateway.interact(interaction);
      pending = true;
    });
  });
  client.on(Events.MessageCreate, (message) =>
    tasks.track(async () => {
      const result = await Result.tryPromise(() => gateway.receive(message));
      if (Result.isError(result)) console.warn("Discord intake failed");
      if (result.isErr() || result.value) pending = true;
    }),
  );
  const monitor = tasks.track(async () => {
    let heartbeat = Date.now();
    while (!tasks.draining) {
      // Renew the writer lease even when the bot has no work.
      if (Date.now() >= heartbeat) {
        if (!(await ledger.renew())) {
          ledger.fence();
          console.error("Lost the gateway lease");
          process.exitCode = 1;
          break;
        }
        heartbeat = Date.now() + 12_000;
        pending = true;
      }
      if (pending && !tasks.draining) {
        pending = false;
        if (await gateway.sweep()) pending = true;
      }
      await Bun.sleep(750);
    }
  });
  await Promise.race([monitor, tasks.shutdown]);
  if (!tasks.draining) process.exitCode = 1;
  if (!(await tasks.drain(ledger, gateway)))
    console.warn("Gateway fenced with unfinished operations");
}

async function run(config: Settings, tasks: GatewayDrain) {
  const redis = new RedisClient(config.REDIS_URL);
  const ledger = new Ledger(redis, "wack:" + config.DISCORD_BOT_CLIENT_ID);
  const client = new Client({
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
    rest: { retries: 0 },
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildScheduledEvents,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { parse: [], repliedUser: false },
  });
  const running = await Result.tryPromise(async () => {
    while (!tasks.draining && !(await ledger.acquire())) await Bun.sleep(2000);
    if (tasks.draining) return;
    client.on(Events.Error, () => console.warn("Discord gateway error"));
    await client.login(config.DISCORD_BOT_TOKEN);
    const deadline = Date.now() + 15_000;
    while (!client.isReady() && !tasks.draining && Date.now() < deadline) await Bun.sleep(100);
    if (tasks.draining) return;
    if (
      !client.isReady() ||
      client.user.id !== config.DISCORD_BOT_CLIENT_ID ||
      !(await ledger.renew())
    ) {
      console.error("Gateway identity or lease check failed");
      process.exitCode = 1;
      return;
    }
    await listen(client, config, ledger, tasks);
  });
  tasks.stop();
  ledger.fence();
  await Result.tryPromise(() => client.destroy());
  await ledger.release();
  redis.close();
  if (Result.isError(running)) {
    console.error("The gateway stopped unexpectedly");
    process.exitCode = 1;
  }
}

async function main() {
  const tasks = new GatewayDrain();
  process.once("SIGTERM", () => tasks.stop());
  process.once("SIGINT", () => tasks.stop());
  const server = Bun.serve({
    port: 8080,
    fetch(request) {
      if (URL.parse(request.url)?.pathname !== "/live")
        return new Response("Not found", { status: 404 });
      return new Response(tasks.draining ? "draining" : "alive");
    },
  });
  if (process.env.DISCORD_BOT_TOKEN || process.env.DISCORD_BOT_CLIENT_ID) {
    const parsed = settings.safeParse(process.env);
    if (parsed.success) await run(parsed.data, tasks);
    else {
      console.error(
        "Invalid gateway configuration",
        parsed.error.issues.map((issue) => issue.path.join(".")),
      );
      process.exitCode = 1;
    }
  } else {
    console.log("Gateway awaiting Discord credentials. No login.");
    await tasks.shutdown;
  }
  await server.stop(true);
}

if (import.meta.main) await main();
