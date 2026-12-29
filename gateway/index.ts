/** @fileoverview One Bun daemon holds the Discord connection and recovers unfinished replies. */
import { Result } from "better-result";
import { RedisClient } from "bun";
import { Client, Events, GatewayIntentBits } from "discord.js";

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

async function run(config: Settings) {
  const redis = new RedisClient(config.REDIS_URL);
  const ledger = new Ledger(redis, "wack:" + config.DISCORD_BOT_CLIENT_ID);
  const client = new Client({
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
    console.info("Discord ready", {
      bot: client.user.id,
      channels: config.DISCORD_CHANNEL_IDS.length,
    });
    let pending = true;
    let heartbeat = Date.now();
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
