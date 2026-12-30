/** @fileoverview Carry only Discord coordinates and a digest across the delivery boundary. */

import { createHash } from "node:crypto";

import { discordSnapshot, historyAudience } from "@wack/discord/members.ts";
import { Result, TaggedError } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import { discordRead, guildId, recheckCapability, evidenceAllowed } from "./access.ts";
import { discordId } from "./policy.ts";

export const discordHistory = new Set([
  "discord__get_message",
  "discord__fetch_messages",
  "discord__search_messages",
]);

export const historySource = z.strictObject({
  channel: discordId,
  message: discordId,
  digest: z.hash("sha256"),
});
export type HistorySource = z.output<typeof historySource>;

/** Provider information and response text can expose messages outside the current scope. */
export class HistoryUnavailable extends TaggedError("HistoryUnavailable") {}

const message = z.object({
  id: discordId,
  guild_id: z.literal(guildId).optional(),
  channel_id: discordId,
  type: z.literal([0, 19]),
  author: z.object({ id: discordId }),
  webhook_id: z.never().optional(),
  message_reference: z.object({ type: z.literal(0).optional() }).optional(),
  timestamp: z.iso.datetime({ offset: true }),
  edited_timestamp: z.iso.datetime({ offset: true }).nullish(),
  content: z.string().min(1).max(4000),
});

/** Parent messages and messages in the current public thread share the verified audience. */
export function historyChannels(auth: SessionAuthContext) {
  const { channelId, threadId } = auth.attributes;
  return [...new Set(z.array(discordId).safeParse([channelId, threadId]).data)];
}

/** The bot's rollout channels control intake, not the set of sources it can search. */
export async function historyAccess(
  auth: SessionAuthContext,
  channel: string,
  action: "investigate" | "disclose",
  read = discordRead,
) {
  if (!discordId.safeParse(channel).success) return false;
  if (historyChannels(auth).includes(channel)) return true;
  const audience = await historyAudience(channel, auth.principalId, read);
  return audience !== "restricted" && evidenceAllowed(auth, action, audience);
}

/** Archive matches are hints. Only the current Discord message can supply evidence. */
export async function historyEvidence(channel: string, id: string, read = discordRead) {
  if (!discordId.safeParse(channel).success || !discordId.safeParse(id).success)
    return Result.err(new HistoryUnavailable());
  const value = await read("/channels/" + channel + "/messages/" + id);
  const item = message.safeParse(value).data;
  if (item?.id !== id || item.channel_id !== channel || !item.content.trim())
    return Result.err(new HistoryUnavailable());
  const digest = createHash("sha256").update(JSON.stringify(item)).digest("hex");
  return Result.ok({
    source: { channel, message: id, digest },
    author: item.author.id,
    sentAt: item.timestamp,
    text: item.content,
    url: "https://discord.com/channels/" + guildId + "/" + channel + "/" + id,
  });
}

/** Refuse the whole answer if Discord no longer supplies the same evidence. */
export async function recheckHistory(
  auth: SessionAuthContext,
  sources: readonly HistorySource[],
  read = discordRead,
) {
  const snapshot = discordSnapshot(read);
  if (
    !sources.length ||
    sources.length > 48 ||
    !sources.every((ref) => historySource.safeParse(ref).success)
  )
    return false;
  if (!(await recheckCapability(auth, "history.search", snapshot))) return false;
  const verified = await Result.tryPromise(async () => {
    for (let start = 0; start < sources.length; start += 4) {
      const checks = await Promise.all(
        sources.slice(start, start + 4).map(async (ref) => {
          if (!(await historyAccess(auth, ref.channel, "disclose", snapshot))) return false;
          const result = await historyEvidence(ref.channel, ref.message, snapshot);
          return Result.isOk(result) && result.value.source.digest === ref.digest;
        }),
      );
      if (!checks.every(Boolean)) return false;
    }
    return recheckCapability(auth, "history.search", read);
  });
  return Result.isOk(verified) && verified.value;
}
