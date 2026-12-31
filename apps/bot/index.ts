/** @fileoverview Run the Discord bot as a single Discord.js client on its own daemon. */

import { guildId } from "@wack/discord/members.ts";
import { Result } from "better-result";
import { RedisClient } from "bun";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";

import { Ledger } from "./coordination.ts";
import { Tasks } from "./lifecycle.ts";
import { registerCommands } from "./register-commands.ts";
import { listen } from "./runtime.ts";
import { settings, welcomeMode, type Settings } from "./settings.ts";

/** The guild and token must match the configured application before listeners attach. */
export function identified(client: Client, config: Settings): client is Client<true> {
  return (
    client.isReady() &&
    client.user.id === config.DISCORD_BOT_CLIENT_ID &&
    client.guilds.cache.has(guildId)
  );
}

async function run(config: Settings, tasks: Tasks) {
  const redis = new RedisClient(config.REDIS_URL);
  const ledger = new Ledger(redis, "wack:" + config.DISCORD_BOT_CLIENT_ID);
  const welcome = welcomeMode(config);
  const client = new Client({
    partials: [
      Partials.Message,
      Partials.Channel,
      Partials.Reaction,
      Partials.User,
      ...(welcome === "guild" ? [Partials.GuildMember] : []),
    ],
    rest: { retries: 0 },
    intents: [
      GatewayIntentBits.Guilds,
      ...(welcome === "guild" ? [GatewayIntentBits.GuildMembers] : []),
      ...(welcome === "off" ? [] : [GatewayIntentBits.DirectMessages]),
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildScheduledEvents,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: { parse: [], repliedUser: false },
  });
  const running = await Result.tryPromise(async () => {
    // Stagger fresh logins for the same application across Discord's five-second Identify window.
    await tasks.pause(6000);
    while (!tasks.draining && !(await ledger.acquire())) await tasks.pause(2000);
    if (tasks.draining) return;
    client.on(Events.Error, () => console.warn("Bot Discord connection error"));
    await client.login(config.DISCORD_BOT_TOKEN);
    const deadline = Date.now() + 15_000;
    while (!client.isReady() && !tasks.draining && Date.now() < deadline) await tasks.pause(100);
    if (tasks.draining) return;
    if (!identified(client, config) || !(await ledger.renew())) {
      console.error("Discord bot identity, guild or lease check failed");
      process.exitCode = 1;
      return;
    }
    const tick = listen(client, config, ledger, redis, tasks);
    void tasks.track(() =>
      registerCommands(["--apply"], process.env).then((result) => {
        if (Result.isError(result))
          console.warn("Bot command registration failed", result.error.message);
        else console.info("Bot commands synchronized", result.value.changed);
      }),
    );
    console.info("Discord bot ready", {
      bot: client.user.id,
      channels: config.DISCORD_CHANNEL_IDS.length,
    });
    while (!tasks.draining) {
      if (!(await ledger.renew())) {
        console.error("Lost the bot lease");
        process.exitCode = 1;
        return;
      }
      if (client.isReady()) tick();
      await tasks.pause(10_000);
    }
  });
  if (!(await ledger.renew()) || !(await tasks.drain())) {
    tasks.stop();
    console.warn("Discord bot stopped with unfinished jobs");
  }
  await Result.tryPromise(() => client.destroy());
  await ledger.release();
  redis.close();
  if (Result.isError(running)) {
    console.error("The Discord bot stopped unexpectedly");
    process.exitCode = 1;
  }
}

async function main() {
  const tasks = new Tasks();
  process.once("SIGTERM", () => tasks.stop());
  process.once("SIGINT", () => tasks.stop());
  const server = Bun.serve({
    port: 8081,
    fetch(request) {
      if (URL.parse(request.url)?.pathname !== "/live")
        return new Response("Not found", { status: 404 });
      return new Response(tasks.draining ? "draining" : "alive");
    },
  });
  if (!process.env.DISCORD_BOT_CLIENT_ID && !process.env.DISCORD_BOT_TOKEN) {
    console.info("Discord bot awaiting Discord credentials. No login.");
    await tasks.shutdown;
  } else {
    const parsed = settings.safeParse(process.env);
    if (parsed.success) await run(parsed.data, tasks);
    else {
      console.error(
        "Invalid Discord bot configuration",
        parsed.error.issues.map((issue) => issue.path.join(".")),
      );
      process.exitCode = 1;
    }
  }
  await server.stop(true);
}

if (import.meta.main) await main();
