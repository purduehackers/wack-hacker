/** @fileoverview Record delivery attempts before Discord requests and reconcile uncertain outcomes on retry. */
import { createHash } from "node:crypto";

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { RecoveryRequired, retryAfterMs, UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";
import { ChannelType, MessageFlags, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError, PermissionFlagsBits } from "discord.js";
import type { Client } from "discord.js";
import { z } from "zod";

import { enrichSocialPost, socialEmbed } from "./embeds.ts";
import { requireSocialState } from "./poll.ts";
import { socialError } from "./sanitize.ts";
import type { SocialLease } from "./store.ts";
import type { SocialPost, SocialResult, SocialSource } from "./types.ts";

const receiptSchema = z.object({
  id: z.string(),
  flags: z.int().nonnegative().default(0),
});
type SocialMessage = z.output<typeof receiptSchema>;

export interface SocialDelivery {
  readonly send: (source: SocialSource, post: SocialPost) => SocialResult<SocialMessage>;
  readonly find: (post: SocialPost, attemptedAt: number) => SocialResult<SocialMessage | undefined>;
  readonly publish: (message: SocialMessage) => SocialResult;
}

const historySchema = z.array(
  receiptSchema.extend({
    author: z.object({ id: z.string() }),
    timestamp: z.string(),
    embeds: z.array(z.object({ url: z.string().optional() })),
  }),
);

/** Discord can return empty history without Read Message History. Verify access before every request. */
export async function verifySocialsAccess(client: Client<true>, channelId: string): SocialResult {
  const fetched = await Result.tryPromise({
    try: () => client.channels.fetch(channelId, { force: true }),
    catch: socialError,
  });
  if (Result.isError(fetched)) return fetched;
  const channel = fetched.value;
  if (channel?.type !== ChannelType.GuildAnnouncement || channel.guildId !== DISCORD_GUILD_ID) {
    return Result.err(
      new UpstreamError({
        service: "discord socials",
        status: 403,
        detail: "expected the configured guild announcement channel",
      }),
    );
  }
  const access = await Result.tryPromise({
    try: async () => {
      await channel.guild.roles.fetch();
      const member = await channel.guild.members.fetchMe({ force: true });
      return channel
        .permissionsFor(member)
        .has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.ReadMessageHistory,
        ]);
    },
    catch: socialError,
  });
  if (Result.isError(access)) return access;
  if (!access.value) {
    return Result.err(
      new UpstreamError({
        service: "discord socials",
        status: 403,
        detail: "requires View Channel, Send Messages, Embed Links, and Read Message History",
      }),
    );
  }
  return Result.ok(undefined);
}

/** Check the lease and permissions before sending, reading history, or publishing an announcement. */
export function createSocialDelivery(
  client: {
    readonly rest: Pick<Client<true>["rest"], "get" | "post">;
    readonly user: Pick<Client<true>["user"], "id">;
  },
  channelId: string,
  beforeRequest: () => SocialResult,
): SocialDelivery {
  return {
    send: async (source, post) => {
      const enriched = await enrichSocialPost(source, post);
      const guard = await beforeRequest();
      if (Result.isError(guard)) return guard;
      const nonce = createHash("sha256")
        .update(`${channelId}:${source.id}:${source.account}:${post.id}`)
        .digest("hex")
        .slice(0, 25);
      const raw = await Result.tryPromise({
        try: () =>
          client.rest.post(Routes.channelMessages(channelId), {
            body: {
              embeds: [socialEmbed(source, enriched)],
              allowed_mentions: { parse: [] },
              nonce,
              enforce_nonce: true,
            },
            signal: AbortSignal.timeout(20_000),
          }),
        catch: socialError,
      });
      if (Result.isError(raw)) return raw;
      const receipt = receiptSchema.safeParse(raw.value);
      if (!receipt.success) return Result.err(socialError(receipt.error));
      return Result.ok(receipt.data);
    },
    find: async (post, attemptedAt) => {
      let before: string | undefined;
      // Walk back to the attempt. A partial page cannot prove absence.
      for (let page = 0; page < 50; page++) {
        const guard = await beforeRequest();
        if (Result.isError(guard)) return guard;
        const query = new URLSearchParams({ limit: "100" });
        if (before !== undefined) query.set("before", before);
        const raw = await Result.tryPromise({
          try: () =>
            client.rest.get(Routes.channelMessages(channelId), {
              query,
              signal: AbortSignal.timeout(20_000),
            }),
          catch: socialError,
        });
        if (Result.isError(raw)) return raw;
        const messages = historySchema.safeParse(raw.value);
        if (!messages.success) return Result.err(socialError(messages.error));
        const found = messages.data.find(
          (entry) =>
            entry.author.id === client.user.id &&
            entry.embeds.some((embed) => embed.url === post.url),
        );
        if (found !== undefined) return Result.ok(found);
        const last = messages.data.at(-1);
        if (last === undefined || Date.parse(last.timestamp) < attemptedAt - 60_000)
          return Result.ok(undefined);
        before = last.id;
      }
      return Result.err(
        new RecoveryRequired({
          operation: "socials send reconciliation",
          detail: "message history limit reached",
          remediation: "reconcile the pending post before resending it",
        }),
      );
    },
    publish: async (message) => {
      if ((message.flags & MessageFlags.Crossposted) !== 0) return Result.ok(undefined);
      const guard = await beforeRequest();
      if (Result.isError(guard)) return guard;
      const published = await Result.tryPromise({
        try: () =>
          client.rest.post(Routes.channelMessageCrosspost(channelId, message.id), {
            signal: AbortSignal.timeout(20_000),
          }),
        catch: (cause) => cause,
      });
      if (Result.isOk(published)) return Result.ok(undefined);
      // A moderator or another worker can publish between our read and write.
      if (
        published.error instanceof DiscordAPIError &&
        published.error.code === RESTJSONErrorCodes.ThisMessageWasAlreadyCrossposted
      )
        return Result.ok(undefined);
      return Result.err(socialError(published.error));
    },
  };
}

async function sendAndPublish(
  delivery: SocialDelivery,
  source: SocialSource,
  post: SocialPost,
  previousAttempt: number | undefined,
): SocialResult {
  if (previousAttempt !== undefined) {
    const found = await delivery.find(post, previousAttempt);
    if (Result.isError(found)) return found;
    if (found.value !== undefined) return delivery.publish(found.value);
  }
  const sent = await delivery.send(source, post);
  if (Result.isError(sent)) return sent;
  return delivery.publish(sent.value);
}

/** Keep the post pending until Discord confirms both delivery and publication. */
export async function deliverSocialPosts(
  source: SocialSource,
  lease: SocialLease,
  delivery: SocialDelivery,
  now = Date.now(),
): SocialResult {
  const loaded = await requireSocialState(source, lease);
  if (Result.isError(loaded)) return loaded;
  const state = loaded.value;
  for (const pending of state.pending.filter((item) => item.retryAt <= now).slice(0, 10)) {
    const previousAttempt = pending.attemptedAt;
    pending.attempts++;
    pending.attemptedAt ??= now;
    pending.retryAt =
      now + Math.min(6 * 60 * 60_000, 60_000 * 2 ** Math.min(pending.attempts - 1, 9));
    const recorded = await lease.save(state);
    if (Result.isError(recorded)) return recorded;
    const delivered = await sendAndPublish(delivery, source, pending.post, previousAttempt);
    if (Result.isError(delivered)) {
      const retry = retryAfterMs(delivered.error);
      if (retry !== undefined) {
        pending.retryAt = Math.max(pending.retryAt, Date.now() + retry);
        const saved = await lease.save(state);
        if (Result.isError(saved)) return saved;
      }
      return delivered;
    }
    state.pending = state.pending.filter((item) => item.post.id !== pending.post.id);
    const saved = await lease.save(state);
    if (Result.isError(saved)) return saved;
  }
  return Result.ok(undefined);
}
