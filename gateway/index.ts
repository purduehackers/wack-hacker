/** @fileoverview One Bun daemon holds the Discord connection and recovers unfinished replies. */
import { Result } from "better-result";
import { RedisClient } from "bun";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";

import { revokeSource } from "../agent/lib/memory/store.ts";
import { guildId } from "../shared/access.ts";
import { Discord } from "./discord.ts";
import { Ledger } from "./ledger.ts";
import { settings, type Settings } from "./settings.ts";

const shutdown = new AbortController();
process.once("SIGTERM", () => shutdown.abort());
process.once("SIGINT", () => shutdown.abort());
const server = Bun.serve({
  port: 8080,
  fetch(request) {
    if (URL.parse(request.url)?.pathname !== "/live")
      return new Response("Not found", { status: 404 });
    return new Response(shutdown.signal.aborted ? "draining" : "alive");
  },
});

/** Edits invalidate the old quote. Recall independently verifies the source after an outage. */
function watchEvidence(client: Client<true>, config: Settings, ledger: Ledger) {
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
  client.on(Events.MessageDelete, (message) => invalidate(message.channelId, message.id));
  client.on(Events.MessageUpdate, (_, message) => {
    if (message.editedTimestamp) void invalidate(message.channelId, message.id);
  });
  client.on(Events.MessageBulkDelete, async (batch) => {
    for (const message of batch.values()) await invalidate(message.channelId, message.id);
  });
}

async function run(config: Settings) {
  const redis = new RedisClient(config.REDIS_URL);
  const ledger = new Ledger(redis, "wack:" + config.DISCORD_BOT_CLIENT_ID);
  const client = new Client({
    partials: [Partials.Message],
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { parse: [], repliedUser: false },
  });
  const running = await Result.tryPromise(async () => {
    while (!shutdown.signal.aborted && !(await ledger.acquire())) await Bun.sleep(2000);
    if (shutdown.signal.aborted) return;
    client.on(Events.Error, () => console.warn("Discord gateway error"));
    await client.login(config.DISCORD_BOT_TOKEN);
    const deadline = Date.now() + 15_000;
    while (!client.isReady() && !shutdown.signal.aborted && Date.now() < deadline)
      await Bun.sleep(100);
    if (shutdown.signal.aborted) return;
    if (
      !client.isReady() ||
      client.user.id !== config.DISCORD_BOT_CLIENT_ID ||
      !(await ledger.renew())
    ) {
      console.error("Gateway identity or lease check failed");
      process.exitCode = 1;
      return;
    }
    const gateway = new Discord(client, config, ledger);
    watchEvidence(client, config, ledger);
    console.info("Discord ready", {
      bot: client.user.id,
      channels: config.DISCORD_CHANNEL_IDS.length,
    });
    let pending = true;
    let heartbeat = Date.now();
    client.on(Events.InteractionCreate, async (interaction) => {
      if (shutdown.signal.aborted || !interaction.isButton()) return;
      const result = await Result.tryPromise(() => gateway.interact(interaction));
      if (Result.isError(result)) console.warn("Discord interaction deferred");
      pending = true;
    });
    client.on(Events.MessageCreate, async (message) => {
      if (shutdown.signal.aborted) return;
      const result = await Result.tryPromise(() => gateway.receive(message));
      if (Result.isError(result)) console.warn("Discord intake failed");
      if (result.isErr() || result.value) pending = true;
    });
    while (!shutdown.signal.aborted) {
      // Renew the writer lease even when the bot has no work.
      if (Date.now() >= heartbeat) {
        if (!(await ledger.renew())) {
          console.error("Lost the gateway lease");
          process.exitCode = 1;
          break;
        }
        heartbeat = Date.now() + 12_000;
        pending = true;
      }
      if (pending) {
        pending = false;
        if (await gateway.sweep()) pending = true;
      }
      await Bun.sleep(750);
    }
  });
  shutdown.abort();
  await Result.tryPromise(() => client.destroy());
  await ledger.release();
  redis.close();
  if (Result.isError(running)) {
    console.error("The gateway stopped unexpectedly");
    process.exitCode = 1;
  }
}

if (process.env.WACK_GATEWAY_ENABLED === "1") {
  const parsed = settings.safeParse(process.env);
  if (parsed.success) await run(parsed.data);
  else {
    console.error(
      "Invalid gateway configuration",
      parsed.error.issues.map((issue) => issue.path.join(".")),
    );
    process.exitCode = 1;
  }
} else {
  console.log("Gateway disabled. No Discord login.");
  await new Promise<void>((resolve) =>
    shutdown.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}
await server.stop(true);
