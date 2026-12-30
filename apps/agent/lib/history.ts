/** @fileoverview Carry only Discord coordinates and a digest across the delivery boundary. */

import { createHash } from "node:crypto";

import { discordSnapshot, readableHistory } from "@wack/discord/members.ts";
import { Result, TaggedError } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import { discordRead, guildId, recheckCapability } from "./access.ts";
import { discordId, permits } from "./policy.ts";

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

const embed = z.object({
  title: z.string().optional(),
  footer: z.object({ text: z.string() }).optional(),
  author: z.object({ name: z.string() }).optional(),
  description: z.string().optional(),
  fields: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
});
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
  content: z.string().max(4000),
  attachments: z
    .array(z.object({ id: discordId }))
    .max(10)
    .optional(),
  embeds: z.array(embed).max(10).optional(),
});

/** Rollout channels control intake. Check each original against the requester’s current role. */
export async function historyAccess(auth: SessionAuthContext, channel: string, read = discordRead) {
  if (!discordId.safeParse(channel).success) return false;
  if (channel === auth.attributes.channelId || channel === auth.attributes.threadId) return true;
  const staff = auth.attributes.organizer === "true" || auth.attributes.staff === "true";
  return readableHistory(channel, auth.principalId, permits(staff, "organizers"), read);
}

export const archiveRow = z.object({
  id: discordId,
  channel: discordId,
  author: discordId,
  editedAt: z.iso.datetime({ offset: true }).nullable(),
  fields: z.array(z.object({ kind: z.string(), path: z.string(), text: z.string() })),
});
type Row = z.output<typeof archiveRow>;

/** Bind OCR to the same author's exact revision and attachment position. */
function imageText(item: z.output<typeof message>, row: Row) {
  if (
    item.author.id !== row.author ||
    item.id !== row.id ||
    item.channel_id !== row.channel ||
    (row.editedAt
      ? Date.parse(row.editedAt) !== Date.parse(item.edited_timestamp ?? "")
      : !!item.edited_timestamp)
  )
    return [];
  return row.fields.flatMap(({ kind, path, text }) => {
    const index = /^attachments\[(\d+)\]$/u.exec(path)?.[1];
    if (kind !== "ocr" || index === undefined || !item.attachments?.[Number(index)] || !text.trim())
      return [];
    return ["[Image OCR, may contain errors] " + text];
  });
}

/** Only use evidence from a live Discord message. Recheck its digest before delivery. */
export async function historyEvidence(
  channel: string,
  id: string,
  read = discordRead,
  archive?: Row | "recheck",
) {
  if (!discordId.safeParse(channel).success || !discordId.safeParse(id).success)
    return Result.err(new HistoryUnavailable());
  const value = await read("/channels/" + channel + "/messages/" + id);
  const item = message.safeParse(value).data;
  if (item?.id !== id || item.channel_id !== channel) return Result.err(new HistoryUnavailable());
  const parts = [item.content];
  for (const card of item.embeds ?? []) {
    const fields = card.fields?.map(({ name, value }) => name + ": " + value) ?? [];
    const text = [card.title, card.description, card.author?.name, ...fields, card.footer?.text]
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) parts.push("[Discord embed] " + text);
  }
  const images = archive && archive !== "recheck" ? imageText(item, archive) : [];
  parts.push(...images);
  const supported = images.length > 0 || (archive === "recheck" && !!item.attachments?.length);
  const text = parts.join("\n").trim();
  if (!text && !supported) return Result.err(new HistoryUnavailable());
  const digest = createHash("sha256").update(JSON.stringify(item)).digest("hex");
  return Result.ok({
    source: { channel, message: id, digest },
    author: item.author.id,
    sentAt: item.timestamp,
    text,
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
          if (!(await historyAccess(auth, ref.channel, snapshot))) return false;
          const result = await historyEvidence(ref.channel, ref.message, snapshot, "recheck");
          return Result.isOk(result) && result.value.source.digest === ref.digest;
        }),
      );
      if (!checks.every(Boolean)) return false;
    }
    return recheckCapability(auth, "history.search", read);
  });
  return Result.isOk(verified) && verified.value;
}
