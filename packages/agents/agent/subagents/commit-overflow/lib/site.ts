import { createHmac } from "node:crypto";

import { z } from "zod";

import { env } from "../../../env.ts";

/**
 * Signed reads from commit.purduehackers.com.
 *
 * The site's `/api/discord` endpoint is the bot's ingest path. It also answers
 * three read actions under the same HMAC: `view` (the slash command's summary),
 * `profile` and `community`. The secret is the one the bot already uses, so a
 * read here can never write anything.
 */

export const SITE = "https://commit.purduehackers.com";

function signed(body: string, secret: string, time = Date.now()) {
  const stamp = String(time);
  return {
    "content-type": "application/json",
    "x-commit-time": stamp,
    "x-commit-signature": createHmac("sha256", secret)
      .update(stamp + "." + body)
      .digest("hex"),
  };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const stats = z.object({ total: z.int(), longest: z.int(), current: z.int() });

export const profileSchema = z.object({
  season: z.string(),
  handle: z.string(),
  displayName: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  url: z.string().nullable(),
  thread: z.string(),
  page: z.url(),
  threadUrl: z.url(),
  avatar: z.url(),
  cover: z.string().nullable(),
  coverDithered: z.boolean(),
  created: z.number(),
  start: day,
  end: day,
  today: day,
  activity: z.array(z.object({ day, updates: z.int().min(0) })),
  stats,
  updates: z.int().min(0),
  goal: z.int().positive(),
  recent: z.array(
    z.object({
      message: z.string(),
      day,
      posted: z.number(),
      content: z.string(),
      link: z.url(),
      attachments: z.int().min(0),
      image: z.string().nullable(),
    }),
  ),
});
export type Profile = z.output<typeof profileSchema>;

export const communitySchema = z.object({
  season: z.string(),
  start: day,
  end: day,
  today: day,
  goal: z.int().positive(),
  badge: z.int().positive(),
  projects: z.int().min(0),
  builderDays: z.int().min(0),
  updates: z.int().min(0),
  badges: z.int().min(0),
  activity: z.array(z.object({ day, builders: z.int().min(0), updates: z.int().min(0) })),
  page: z.url(),
});
export type Community = z.output<typeof communitySchema>;

async function read(payload: unknown, signal?: AbortSignal): Promise<unknown> {
  const secret = env.COMMIT_OVERFLOW_SECRET;
  if (!secret) throw new Error("COMMIT_OVERFLOW_SECRET is not configured");
  const body = JSON.stringify(payload);
  const response = await fetch(`${SITE}/api/discord`, {
    method: "POST",
    body,
    headers: signed(body, secret),
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
  });
  if (response.status === 400) {
    // A site deploy without these actions rejects them as malformed snapshots.
    throw new Error("The Commit Overflow site does not support this read yet");
  }
  if (!response.ok) throw new Error(`Commit Overflow returned ${response.status}`);
  return await response.json();
}

export async function readProfile(owner: string, signal?: AbortSignal) {
  return profileSchema.nullable().parse(await read({ action: "profile", owner }, signal));
}

export async function readCommunity(signal?: AbortSignal) {
  return communitySchema.parse(await read({ action: "community" }, signal));
}
