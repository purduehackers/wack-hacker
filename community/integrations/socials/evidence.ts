/** @fileoverview Recover only a bot-authored copy of the exact post at its reserved destination. */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import type { Client } from "discord.js";
import { z } from "zod";

import { RecoveryRequired } from "../../../shared/core/errors.ts";
import { discordId } from "../../../shared/discord-ids.ts";
import { socialEmbed } from "./embeds.ts";
import { socialError } from "./sanitize.ts";
import type { SocialPending } from "./store.ts";
import type { SocialPost, SocialResult, SocialSource } from "./types.ts";

const receiptSchema = z.object({
  id: discordId,
  flags: z.int().nonnegative().default(0),
});
export type SocialMessage = z.output<typeof receiptSchema>;

export const publicationSchema = receiptSchema.extend({
  channel_id: discordId,
  author: z.object({ id: discordId }),
});
const messageSchema = publicationSchema.extend({
  timestamp: z.iso.datetime({ offset: true }),
  nonce: z.union([z.string(), z.number()]).nullish(),
  embeds: z.array(
    z.object({
      url: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      timestamp: z.string().optional(),
      author: z.object({ name: z.string() }).optional(),
    }),
  ),
});
const history = z.array(messageSchema).max(100);
type Entry = z.output<typeof messageSchema>;

export interface SocialClient {
  readonly rest: Pick<Client<true>["rest"], "get" | "post">;
  readonly user: Pick<Client<true>["user"], "id">;
}

/** Store the same identity that Discord sees in the request. */
export function socialNonce(channelId: string, source: SocialSource, post: SocialPost) {
  return createHash("sha256")
    .update(`${channelId}:${source.id}:${source.account}:${post.id}`)
    .digest("hex")
    .slice(0, 25);
}

/** Missing or ambiguous evidence never authorizes another write. */
export function uncertain(detail: string) {
  return new RecoveryRequired({
    operation: "socials delivery reconciliation",
    detail,
    remediation: "check the Discord message and publication receipt before resuming this post",
  });
}

function matchesPost(entry: Entry, source: SocialSource, post: SocialPost) {
  const embed = entry.embeds[0];
  const expected = socialEmbed(source, post);
  return (
    entry.embeds.length === 1 &&
    embed?.url === post.url &&
    embed.title === expected.title &&
    embed.description === expected.description &&
    embed.author?.name === expected.author?.name &&
    Date.parse(embed.timestamp ?? "") === Date.parse(post.publishedAt)
  );
}

interface Destination {
  client: SocialClient;
  channelId: string;
  guard: () => SocialResult;
}

function matchesRequest(entry: Entry, target: Destination, source: SocialSource, post: SocialPost) {
  return (
    entry.channel_id === target.channelId &&
    entry.author.id === target.client.user.id &&
    (entry.nonce == undefined ||
      String(entry.nonce) === socialNonce(target.channelId, source, post)) &&
    matchesPost(entry, source, post)
  );
}

/** A malformed send acknowledgement leaves the reservation open for a history read. */
export function sendReceipt(
  raw: unknown,
  target: Destination,
  source: SocialSource,
  post: SocialPost,
) {
  const entry = messageSchema.safeParse(raw).data;
  if (entry && matchesRequest(entry, target, source, post))
    return Result.ok({ id: entry.id, flags: entry.flags });
  return Result.err(uncertain("unexpected Discord send receipt"));
}

async function pinned(
  target: Destination,
  source: SocialSource,
  post: SocialPost,
  id: string,
): SocialResult<SocialMessage> {
  const guard = await target.guard();
  if (Result.isError(guard)) return guard;
  const raw = await Result.tryPromise({
    try: () =>
      target.client.rest.get(Routes.channelMessage(target.channelId, id), {
        signal: AbortSignal.timeout(20_000),
      }),
    catch: socialError,
  });
  if (Result.isError(raw)) return raw;
  const entry = messageSchema.safeParse(raw.value).data;
  if (entry?.id !== id || !matchesRequest(entry, target, source, post))
    return Result.err(uncertain("the reserved message no longer matches the post"));
  return Result.ok({ id: entry.id, flags: entry.flags });
}

async function readPage(target: Destination, before: string | undefined): SocialResult<Entry[]> {
  const guard = await target.guard();
  if (Result.isError(guard)) return guard;
  const query = new URLSearchParams({ limit: "100" });
  if (before) query.set("before", before);
  const raw = await Result.tryPromise({
    try: () =>
      target.client.rest.get(Routes.channelMessages(target.channelId), {
        query,
        signal: AbortSignal.timeout(20_000),
      }),
    catch: socialError,
  });
  if (Result.isError(raw)) return raw;
  const page = history.safeParse(raw.value);
  return page.success ? Result.ok(page.data) : Result.err(socialError(page.error));
}

function withinAttempt(entry: Entry, attemptedAt: number) {
  const offset = Date.parse(entry.timestamp) - attemptedAt;
  return offset >= -5000 && offset <= 90_000;
}

/** For a lost send response, bound the search by time, page count and unique matching evidence. */
export async function findReceipt(
  target: Destination,
  source: SocialSource,
  pending: SocialPending,
): SocialResult<SocialMessage> {
  const { post, attemptedAt, nonce, messageId } = pending;
  if (attemptedAt === undefined || (nonce && nonce !== socialNonce(target.channelId, source, post)))
    return Result.err(uncertain("the reservation does not match this source"));
  if (messageId) return pinned(target, source, post, messageId);
  let before: string | undefined;
  let found: SocialMessage | undefined;
  for (let page = 0; page < 5; page++) {
    const batch = await readPage(target, before);
    if (Result.isError(batch)) return batch;
    for (const entry of batch.value) {
      if (!withinAttempt(entry, attemptedAt) || !matchesRequest(entry, target, source, post))
        continue;
      if (found) return Result.err(uncertain("multiple matching messages"));
      found = { id: entry.id, flags: entry.flags };
    }
    const last = batch.value.at(-1);
    if (!last || batch.value.length < 100 || Date.parse(last.timestamp) < attemptedAt - 5000)
      return found ? Result.ok(found) : Result.err(uncertain("missing message receipt"));
    if (last.id === before) break;
    before = last.id;
  }
  return Result.err(uncertain("message history limit reached"));
}
