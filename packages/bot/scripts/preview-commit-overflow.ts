// Standalone preview deployment in the Wack Hacker project. No gateway login,
// production bot release, or Discord writes. Messages contain only a sequence.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import { handleCallback, send } from "@vercel/queue";
import { ChannelType, Client } from "discord.js";
import { z } from "zod";

import { collectThread, seasonThread, signedRequest } from "../src/integrations/commit-overflow.ts";

const end = Date.parse("2026-12-21T06:00:00-05:00");
const topic = "commit-overflow-2026-preview";
const config = z
  .object({
    VERCEL_ENV: z.literal("preview"),
    VERCEL_DEPLOYMENT_ID: z.string().min(1),
    DISCORD_BOT_TOKEN: z.string().min(1),
    REDIS_URL: z.string().min(1),
    COMMIT_OVERFLOW_PREVIEW_OWNER: z.string().regex(/^\d{15,22}$/u),
    COMMIT_OVERFLOW_PREVIEW_URL: z
      .string()
      .regex(/^https:\/\/commit-overflow-website-git-[a-z0-9-]+-purdue-hackers\.vercel\.app$/u),
    COMMIT_OVERFLOW_PREVIEW_KEY: z.string().min(32),
    COMMIT_OVERFLOW_PREVIEW_ACCESS: z.string().min(16),
  })
  .parse(process.env);
const owner = config.COMMIT_OVERFLOW_PREVIEW_OWNER;
const redis = getRedis({ url: config.REDIS_URL });
const deployment = config.VERCEL_DEPLOYMENT_ID;
const key = topic + ":" + owner;
const expiry = { ex: Math.max(60, Math.ceil((end - Date.now()) / 1000) + 3600) };
const cache = z.object({
  thread: z.string(),
  created: z.int(),
  digest: z.string(),
  updated: z.int(),
  updates: z.int(),
});

async function post(snapshot: unknown) {
  const signed = signedRequest(JSON.stringify(snapshot), config.COMMIT_OVERFLOW_PREVIEW_KEY);
  const res = await fetch(config.COMMIT_OVERFLOW_PREVIEW_URL + "/api/discord", {
    ...signed,
    headers: {
      ...signed.headers,
      "x-vercel-protection-bypass": config.COMMIT_OVERFLOW_PREVIEW_ACCESS,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(18_000),
  });
  if (!res.ok) throw new Error("Preview returned " + res.status);
  return z.object({ state: z.literal("ok"), updates: z.int() }).parse(await res.json());
}

async function refresh(client: Client) {
  const stored = cache.safeParse(await redis.get(key + ":last")).data;
  await client.guilds.fetch(DISCORD_GUILD_ID);
  const forum = await client.channels.fetch(DISCORD_IDS.channels.COMMIT_OVERFLOW);
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== DISCORD_GUILD_ID)
    throw new Error("Wrong forum");
  const thread = stored
    ? await client.channels.fetch(stored.thread, { force: true }).catch((e: unknown) => {
        if (e instanceof Error && "code" in e && e.code === 10_003) return undefined;
        throw e;
      })
    : (await forum.threads.fetchActive()).threads.find(
        (t) => t.ownerId === owner && seasonThread(t),
      );
  if (stored && thread === undefined) {
    await post({
      guild: DISCORD_GUILD_ID,
      forum: forum.id,
      owner,
      thread: stored.thread,
      observed: Date.now(),
      created: stored.created,
      deleted: true,
      title: "Removed",
      posts: [],
    });
    await redis.del(key + ":last");
    return "retired";
  }
  if (!thread?.isThread() || thread.ownerId !== owner || !seasonThread(thread)) return "waiting";
  const entry = await collectThread(thread, (id) => isOptedOut(redis, id));
  if (!entry) return "skipped";
  const digest = createHash("sha256")
    .update(JSON.stringify({ ...entry.snapshot, observed: 0 }))
    .digest("hex");
  if (stored?.digest === digest && Date.now() - stored.updated < 3 * 60 * 60 * 1000)
    return "unchanged";
  const { updates } = await post(entry.snapshot);
  await redis.set(
    key + ":last",
    { thread: thread.id, created: entry.snapshot.created, digest, updated: Date.now(), updates },
    expiry,
  );
  return "synced";
}

async function enqueue(sequence: number, delaySeconds: number) {
  await send(topic, { sequence }, { delaySeconds, idempotencyKey: deployment + "-" + sequence });
}
const consume = handleCallback(async (payload: unknown) => {
  const { sequence } = z.object({ sequence: z.int().nonnegative() }).parse(payload);
  if (Date.now() >= end || (await redis.get(key)) !== deployment) return;
  // A temporary Discord or website failure cannot terminate the chain.
  await enqueue(sequence + 1, 20);
  const client = new Client({ intents: [] });
  client.rest.setToken(config.DISCORD_BOT_TOKEN);
  try {
    const state = await refresh(client);
    await redis.set(key + ":health", { sequence, state, checked: Date.now() }, expiry);
  } catch (e) {
    const state =
      e instanceof Error && /^Preview returned \d{3}$/u.test(e.message)
        ? e.message
        : "refresh failed";
    await redis.set(key + ":health", { sequence, state, checked: Date.now() }, expiry);
  } finally {
    await client.destroy();
  }
});
export default async function handler(req: IncomingMessage, output: ServerResponse) {
  output.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") {
    const active = (await redis.get(key)) === deployment && Date.now() < end;
    output.end(JSON.stringify({ active, last: await redis.get(key + ":health") }));
    return;
  }
  if (req.method !== "POST" || Date.now() >= end) {
    output.writeHead(404).end();
    return;
  }
  const body = await text(req);
  if (req.url?.includes("?start")) {
    const mac = createHmac("sha256", config.COMMIT_OVERFLOW_PREVIEW_KEY)
      .update(deployment)
      .digest();
    const value = Buffer.from(body, "hex");
    if (mac.length !== value.length || !timingSafeEqual(mac, value)) {
      output.writeHead(403).end();
      return;
    }
    await redis.set(key, deployment, expiry);
    await enqueue(0, 0);
    output.end("started");
    return;
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined && !Array.isArray(value)) headers.set(name, value);
  const response = await consume(
    new Request("https://worker.local/api/preview", { method: "POST", headers, body }),
  );
  output.writeHead(response.status, Object.fromEntries(response.headers));
  output.end(await response.text());
}
