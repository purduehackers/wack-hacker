/**
 * Single-tester local runner. Reuse the real snapshot reader without starting
 * another Discord gateway or giving the website the bot's credentials.
 */
import { createHash } from "node:crypto";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import { ChannelType, Client, type ThreadChannel } from "discord.js";
import { z } from "zod";

import { collectThread, seasonThread, signedRequest } from "../src/integrations/commit-overflow.ts";

const config = z
  .object({
    DISCORD_BOT_TOKEN: z.string().min(1),
    REDIS_URL: z.string().min(1),
    COMMIT_OVERFLOW_PREVIEW_OWNER: z.string().regex(/^\d{15,22}$/u),
    COMMIT_OVERFLOW_PREVIEW_URL: z
      .string()
      .regex(/^https:\/\/commit-overflow-website-git-[a-z0-9-]+-purdue-hackers\.vercel\.app$/u),
    COMMIT_OVERFLOW_PREVIEW_KEY: z.string().min(32),
    COMMIT_OVERFLOW_PROJECT_DIR: z.string().min(1),
  })
  .parse(process.env);
const owner = config.COMMIT_OVERFLOW_PREVIEW_OWNER;
const redis = getRedis({ url: config.REDIS_URL });
const client = new Client({ intents: [] });
client.rest.setToken(config.DISCORD_BOT_TOKEN);

async function post(body: unknown) {
  const request = signedRequest(JSON.stringify(body), config.COMMIT_OVERFLOW_PREVIEW_KEY);
  const headers = Object.entries(request.headers).flatMap(([k, v]) => ["-H", k + ": " + v]);
  const child = Bun.spawn(
    [
      "vercel",
      "curl",
      config.COMMIT_OVERFLOW_PREVIEW_URL + "/api/discord",
      "--scope",
      "purdue-hackers",
      "--",
      "--silent",
      "--fail",
      "--max-time",
      "20",
      ...headers,
      "--data-binary",
      "@-",
    ],
    {
      cwd: config.COMMIT_OVERFLOW_PROJECT_DIR,
      env: { PATH: process.env["PATH"], HOME: process.env["HOME"] },
      stdin: new Blob([request.body]),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const response = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error("Preview request failed");
  return new Response(response).json();
}

let previous: ThreadChannel | undefined;
let fingerprint = "";
let refreshed = 0;
async function publish(thread: ThreadChannel, deleted = false) {
  if (thread.ownerId !== owner || !seasonThread(thread)) return;
  const entry = await collectThread(thread, (id) => isOptedOut(redis, id), deleted);
  if (!entry) return;
  const digest = createHash("sha256")
    .update(JSON.stringify({ ...entry.snapshot, observed: 0 }))
    .digest("hex");
  if (fingerprint === digest && Date.now() - refreshed < 3 * 60 * 60 * 1000) return;
  const result = z
    .object({ state: z.literal("ok"), updates: z.int() })
    .parse(await post(entry.snapshot));
  fingerprint = digest;
  refreshed = Date.now();
  console.info(
    deleted ? "Retired preview thread" : `Synced ${result.updates} update(s) to the preview`,
  );
}
async function refresh() {
  const forum = await client.channels.fetch(DISCORD_IDS.channels.COMMIT_OVERFLOW);
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== DISCORD_GUILD_ID)
    throw new Error("Wrong forum");
  if (previous) {
    // Do not scan the guild if the tester already picked a project.
    // Only Unknown Channel is proof of deletion. Permission errors must retry.
    const known = await client.channels.fetch(previous.id, { force: true }).catch((e: unknown) => {
      if (e instanceof Error && "code" in e && e.code === 10_003) return undefined;
      throw e;
    });
    if (known !== undefined) {
      if (!known?.isThread()) throw new Error("Thread unavailable");
      await publish(known);
      return;
    }
    await publish(previous, true);
    previous = undefined;
  }
  const { threads } = await forum.threads.fetchActive();
  const current = threads.find((t) => t.ownerId === owner && seasonThread(t));
  if (!current) return;
  previous = current;
  await publish(current);
}
async function start() {
  await client.guilds.fetch(DISCORD_GUILD_ID);
  await post({ action: "view", owner });
  console.info("Connected to the protected preview");
  if (process.argv.includes("--once")) {
    await refresh();
    console.info(previous ? "Project ready" : "Waiting for the tester's project thread");
    return;
  }
  while (Date.now() < Date.parse("2026-12-21T06:00:00-05:00")) {
    try {
      await refresh();
    } catch {
      console.warn("Unable to refresh the preview. Retrying.");
    }
    await Bun.sleep(20_000);
  }
}
await start().catch((error: unknown) => {
  console.error("Preview sync failed", error instanceof Error ? error.name : "unknown");
  process.exitCode = 1;
});
await client.destroy();
process.exit(process.exitCode ?? 0);
