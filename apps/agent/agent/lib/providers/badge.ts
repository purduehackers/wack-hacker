/** @fileoverview Resolve artwork directly from the requester’s Discord message after approval. */

import {
  PENDING,
  configuredBadges,
  trackBadge,
  retireBadge,
  refreshBadge,
} from "@wack/badges/delivery.ts";
import { discordId } from "@wack/discord/ids.ts";
import { RecoveryRequired } from "@wack/io/errors.ts";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { recheckCapability } from "../../../lib/access.ts";
import { policySettings } from "../../../lib/policy.ts";
import { discordRest } from "./lib/discord/client.ts";
import { defineDomainTool } from "./lib/policy/domain-tools.ts";
import { getRedis } from "./redis.ts";
type File = { name: string; size: number; url: string };
/** Validate Discord's attachment metadata. The service parses the actual SVG. */
export function validArtwork(file: File) {
  const address = URL.parse(file.url);
  return (
    address?.protocol === "https:" &&
    ["cdn.discordapp.com", "media.discordapp.net"].includes(address.host) &&
    !address.username &&
    !address.password &&
    /^\/(?:ephemeral-)?attachments\/\d{17,20}\/\d{17,20}\/[^/]+$/u.test(address.pathname) &&
    file.name.length <= 256 &&
    /^[^/\\]+\.svg$/iu.test(file.name) &&
    Number.isSafeInteger(file.size) &&
    file.size > 0 &&
    file.size <= 2 * 1024 * 1024
  );
}

const artwork = z
  .object({ filename: z.string(), url: z.string(), size: z.int() })
  .refine((file) => validArtwork({ ...file, name: file.filename }));
export const submitBadge = defineDomainTool({
  description:
    "Submit the SVG on this mention in a badge workshop thread for review. If there are two files the second is the stamp. Use only for explicit submissions.",
  access: { risk: "write", minRole: "public", confirm: "self" },
  requires: [
    "BADGES_API_SECRET",
    "BADGES_URL",
    "DISCORD_BOT_CLIENT_ID",
    "DISCORD_BOT_TOKEN",
    "REDIS_URL",
  ],
  input: z.strictObject({}),
  async execute(_input, ctx) {
    const auth = ctx.session.auth.current;
    const threadId = discordId.safeParse(ctx.session.turn.metadata?.channel).data;
    const messageId = discordId.safeParse(ctx.session.turn.metadata?.source).data;
    const bot = process.env.DISCORD_BOT_CLIENT_ID;
    const badges = configuredBadges(
      getRedis(),
      policySettings.safeParse(process.env).data?.DISCORD_CHANNEL_IDS ?? [],
    );
    if (
      !bot ||
      !badges.enabled ||
      !auth ||
      !threadId ||
      !messageId ||
      auth.attributes.channelId !== badges.channelId ||
      threadId === badges.channelId ||
      threadId !== auth.attributes.threadId
    )
      return { error: "Submit your artwork in a thread in the badges channel." };
    const renew = async () => !ctx.abortSignal.aborted && recheckCapability(auth, "public.create");
    const rest = discordRest();
    const source = z.object({
      id: z.literal(messageId),
      channel_id: z.literal(threadId),
      author: z.object({ id: z.literal(auth.principalId), username: z.string() }),
      attachments: z.array(artwork).min(1).max(2),
    });
    const post = source.safeParse(await rest.get(Routes.channelMessage(threadId, messageId))).data;
    if (!post || !(await renew()))
      return {
        error: "Attach a badge SVG and optionally a stamp SVG, each up to 2 MiB, to the request.",
      };
    const result = await rest.post(Routes.channelMessages(threadId), {
      body: {
        content: PENDING,
        message_reference: { message_id: messageId },
        allowed_mentions: { parse: [], replied_user: false },
        nonce: messageId,
        enforce_nonce: true,
      },
    });
    const reply = z
      .object({
        id: discordId,
        channel_id: z.literal(threadId),
        author: z.object({ id: z.literal(bot) }),
        timestamp: z.iso.datetime({ offset: true }),
      })
      .safeParse(result).data;
    if (!reply) return { error: "I could not verify the workshop status reply." };
    const record = { userId: auth.principalId, messageId, threadId };
    const receipt = { ...record, replyId: reply.id, startedAt: Date.parse(reply.timestamp) };
    const tracked = await trackBadge(badges, receipt);
    if (!tracked.isOk() || !tracked.value || !(await renew()))
      return { error: "Could not confirm badge tracking." };
    const sent = await badges.api.submit({
      ...record,
      username: post.author.username,
      attachments: post.attachments,
    });
    if (sent.isErr()) {
      if (!RecoveryRequired.is(sent.error) && (await renew())) {
        await rest.patch(Routes.channelMessage(threadId, reply.id), {
          body: {
            content:
              "The workshop declined this submission. Check your artwork and workshop access.",
          },
        });
        await retireBadge(badges, receipt);
      }
      return {
        error: "Could not verify workshop receipt. Check the status reply before resubmitting.",
      };
    }
    await refreshBadge(badges, rest, bot, receipt, renew);
    return { ok: true, replyId: reply.id, status: "submitted" };
  },
});
