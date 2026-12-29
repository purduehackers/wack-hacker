/** @fileoverview Record delivery attempts before Discord requests and reconcile uncertain outcomes on retry. */
import { Result } from "better-result";
import { ChannelType, MessageFlags, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError, PermissionFlagsBits } from "discord.js";
import type { Client } from "discord.js";

import { guildId, organizerAudience } from "../../../shared/discord-members.ts";
import { devverId } from "../../core/discord/constants.ts";
import { retryAfterMs, UpstreamError } from "../../core/errors.ts";
import { enrichSocialPost, socialEmbed } from "./embeds.ts";
import {
  findReceipt,
  publicationSchema,
  sendReceipt,
  socialNonce,
  uncertain,
  type SocialClient,
  type SocialMessage,
} from "./evidence.ts";
import { socialError } from "./sanitize.ts";
import type { SocialLease, SocialPending } from "./store.ts";
import type { SocialPost, SocialResult, SocialSource } from "./types.ts";

export interface SocialTarget {
  readonly botId: string;
  readonly channelId: string;
  readonly crosspost: boolean;
}

export interface SocialDelivery {
  readonly send: (
    source: SocialSource,
    post: SocialPost,
    reserve: (nonce: string) => SocialResult,
  ) => SocialResult<SocialMessage>;
  readonly find: (source: SocialSource, pending: SocialPending) => SocialResult<SocialMessage>;
  readonly publish: (message: SocialMessage, reserve: () => SocialResult) => SocialResult;
}

/** Discord can return empty history without Read Message History. Verify access before every request. */
export async function verifySocialsAccess(
  client: Client<true>,
  target: SocialTarget,
): SocialResult {
  const { botId, channelId, crosspost } = target;
  const fetched = await Result.tryPromise({
    try: () => client.channels.fetch(channelId, { force: true }),
    catch: socialError,
  });
  if (Result.isError(fetched)) return fetched;
  const channel = fetched.value;
  if (
    !channel ||
    (channel.type !== ChannelType.GuildAnnouncement && channel.type !== ChannelType.GuildText) ||
    (channel.type === ChannelType.GuildAnnouncement) !== crosspost ||
    channel.guildId !== guildId ||
    channel.id !== channelId ||
    client.user.id !== botId
  ) {
    return Result.err(
      new UpstreamError({
        service: "discord socials",
        status: 403,
        detail: "the destination does not match this social workflow",
      }),
    );
  }
  const access = await Result.tryPromise({
    try: async () => {
      const roles = await channel.guild.roles.fetch();
      const member = await channel.guild.members.fetchMe({ force: true });
      if (member.id !== botId) return false;
      if (crosspost) {
        if (
          !channel.permissionsFor(channel.guild.roles.everyone).has(PermissionFlagsBits.ViewChannel)
        )
          return false;
      } else if (
        !organizerAudience(
          channel.permissionOverwrites.cache.map(({ id, type, allow, deny }) => ({
            id,
            type,
            allow: allow.bitfield,
            deny: deny.bitfield,
          })),
          roles.map(({ id, permissions, tags }) => ({
            id,
            permissions: permissions.bitfield,
            tags: { bot_id: tags?.botId },
          })),
          botId,
          channelId,
          devverId,
        )
      )
        return false;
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
  client: SocialClient,
  channelId: string,
  beforeRequest: () => SocialResult,
  crosspost: boolean,
  renew: () => Promise<boolean>,
): SocialDelivery {
  const target = { client, channelId, guard: beforeRequest };
  return {
    send: async (source, post, reserve) => {
      const enriched = await enrichSocialPost(source, post);
      const guard = await beforeRequest();
      if (Result.isError(guard)) return guard;
      const nonce = socialNonce(channelId, source, post);
      const claim = await reserve(nonce);
      if (Result.isError(claim)) return claim;
      if (!(await renew())) return Result.err(socialError("lost writer lease"));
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
      return sendReceipt(raw.value, target, source, post);
    },
    find: (source, pending) => findReceipt(target, source, pending),
    publish: async (message, reserve) => {
      if (!crosspost || (message.flags & MessageFlags.Crossposted) !== 0)
        return Result.ok(undefined);
      const guard = await beforeRequest();
      if (Result.isError(guard)) return guard;
      const claim = await reserve();
      if (Result.isError(claim)) return claim;
      if (!(await renew())) return Result.err(socialError("lost writer lease"));
      const published = await Result.tryPromise({
        try: () =>
          client.rest.post(Routes.channelMessageCrosspost(channelId, message.id), {
            signal: AbortSignal.timeout(20_000),
          }),
        catch: (cause) => cause,
      });
      if (Result.isOk(published)) {
        const receipt = publicationSchema.safeParse(published.value).data;
        if (
          receipt?.id !== message.id ||
          receipt.channel_id !== channelId ||
          receipt.author.id !== client.user.id ||
          !(receipt.flags & MessageFlags.Crossposted)
        )
          return Result.err(uncertain("unexpected crosspost receipt"));
        return Result.ok(undefined);
      }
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

// Keep exhausted reservations in the durable queue for inspection. Polling still knows the post ID.
const MAX_RECOVERIES = 4;

interface Attempt {
  source: SocialSource;
  pending: SocialPending;
  delivery: SocialDelivery;
  save: () => SocialResult;
  clock: () => number;
}

/** Persist the read budget before each recovery so a crashing worker cannot restart it. */
async function obtainMessage(attempt: Attempt): SocialResult<SocialMessage> {
  const { pending, save, source, delivery, clock } = attempt;
  if (pending.attemptedAt !== undefined) {
    pending.recoveries = (pending.recoveries ?? 0) + 1;
    const recorded = await save();
    if (Result.isError(recorded)) return recorded;
    return delivery.find(source, pending);
  }
  return delivery.send(source, pending.post, async (nonce) => {
    pending.attemptedAt = clock();
    pending.nonce = nonce;
    return save();
  });
}

async function sendAndPublish(attempt: Attempt): SocialResult {
  const { pending, save, delivery, clock } = attempt;
  const sent = await obtainMessage(attempt);
  if (Result.isError(sent)) return sent;
  return delivery.publish(sent.value, async () => {
    // The old queue had no separate publish reservation. An earlier crosspost could still be in flight.
    if (!pending.nonce || pending.publishAttemptedAt !== undefined)
      return Result.err(uncertain("publication has no confirmed receipt"));
    pending.messageId = sent.value.id;
    pending.publishAttemptedAt = clock();
    return save();
  });
}

/** Keep the post pending until Discord confirms both delivery and publication. */
export async function deliverSocialPosts(
  source: SocialSource,
  lease: SocialLease,
  delivery: SocialDelivery,
  at?: number,
): SocialResult {
  const loaded = await lease.load();
  if (Result.isError(loaded)) return loaded;
  const state = loaded.value;
  if (!state) return Result.ok();
  const clock = () => at ?? Date.now();
  const due = state.pending.filter(
    (item) => (item.recoveries ?? 0) < MAX_RECOVERIES && item.retryAt <= clock(),
  );
  for (const pending of due.slice(0, 10)) {
    pending.attempts++;
    pending.retryAt =
      clock() + Math.min(6 * 60 * 60_000, 60_000 * 2 ** Math.min(pending.attempts - 1, 9));
    let failedReservation = false;
    const save = async () => {
      const receipt = await lease.save(state);
      failedReservation = Result.isError(receipt);
      return receipt;
    };
    const delivered = await sendAndPublish({ source, pending, delivery, save, clock });
    // A failed Redis response can hide a committed reservation. Never replace it with older state.
    if (failedReservation) return delivered;
    if (Result.isError(delivered)) {
      const retry = retryAfterMs(delivered.error);
      if (retry !== undefined) pending.retryAt = Math.max(pending.retryAt, clock() + retry);
      const recorded = await lease.save(state);
      if (Result.isError(recorded)) return recorded;
      if ((pending.recoveries ?? 0) >= MAX_RECOVERIES)
        return Result.err(uncertain("recovery limit reached"));
      return delivered;
    }
    state.pending = state.pending.filter((item) => item.post.id !== pending.post.id);
    const completed = await lease.save(state);
    if (Result.isError(completed)) return completed;
  }
  return Result.ok(undefined);
}
