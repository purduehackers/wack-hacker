import { z } from "zod";

import { wireNull } from "../../../../../../shared/core/json.ts";
import { discordSnowflakeSchema, isoDateTime } from "./constants.ts";

export const messageReceipt = z.object({
  id: discordSnowflakeSchema,
  channel_id: discordSnowflakeSchema,
  content: z.string(),
});

export const messageSchema = messageReceipt.extend({
  author: z.object({
    id: discordSnowflakeSchema,
    username: z.string(),
    global_name: z.string().nullish(),
    bot: z.boolean().optional(),
  }),
  timestamp: isoDateTime,
  edited_timestamp: isoDateTime.nullish(),
  pinned: z.boolean(),
  attachments: z.array(z.object({ filename: z.string(), url: z.string() })),
  embeds: z.array(z.object({ type: z.string().optional() })),
});

/** Keep attachments and count embeds without copying their full contents. */
export function summarizeMessage(message: z.output<typeof messageSchema>) {
  const { author } = message;
  return {
    id: message.id,
    author: author.global_name ?? author.username,
    authorId: author.id,
    isBot: author.bot ?? false,
    content: message.content,
    timestamp: message.timestamp,
    editedTimestamp: message.edited_timestamp ?? wireNull,
    pinned: message.pinned,
    attachments: message.attachments.map((attachment) => ({
      name: attachment.filename,
      url: attachment.url,
    })),
    embeds: message.embeds.length,
  };
}
