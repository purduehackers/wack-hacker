import { StickerFormatType } from "discord-api-types/v10";
import { z } from "zod";

import { discordSnowflakeSchema } from "./constants.ts";
import { snowflakeCreatedAt } from "./response.ts";

export const emojiSchema = z.object({
  id: discordSnowflakeSchema,
  name: z.string(),
  animated: z.boolean().default(false),
  roles: z.array(discordSnowflakeSchema).default([]),
});

export const stickerSchema = z.object({
  id: discordSnowflakeSchema,
  name: z.string(),
  description: z.string().nullable(),
  tags: z.string(),
  format_type: z.enum(StickerFormatType),
  available: z.boolean().optional(),
});

/** Include the GIF URL for animated emoji. */
export function summarizeEmoji(emoji: z.output<typeof emojiSchema>) {
  return {
    id: emoji.id,
    name: emoji.name,
    animated: emoji.animated,
    url: `https://cdn.discordapp.com/emojis/${emoji.id}.${emoji.animated ? "gif" : "png"}`,
    roles: emoji.roles,
    createdAt: snowflakeCreatedAt(emoji.id),
  };
}

/** Use the JSON asset for Lottie stickers. */
export function summarizeSticker(sticker: z.output<typeof stickerSchema>) {
  return {
    id: sticker.id,
    name: sticker.name,
    description: sticker.description,
    tags: sticker.tags,
    formatType: sticker.format_type,
    available: sticker.available,
    url: `https://cdn.discordapp.com/stickers/${sticker.id}.${sticker.format_type === StickerFormatType.Lottie ? "json" : "png"}`,
  };
}
