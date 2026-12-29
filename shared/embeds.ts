import { z } from "zod";

/** Discord's per-message limits for embeds, in characters across every embed. */
export const MAX_EMBEDS = 10;
const MAX_EMBED_TEXT = 6_000;

const embedUrl = z.url({ protocol: /^https$/u }).max(2_048);

/**
 * Replies follow Discord's field limits and allow only HTTPS links.
 * Discord supplies the video and provider blocks.
 */
export const renderEmbedSchema = z.strictObject({
  title: z.string().min(1).max(256).optional(),
  url: embedUrl.optional(),
  description: z.string().min(1).max(4_096).optional(),
  color: z.int().min(0).max(0xffffff).optional(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
  author: z
    .strictObject({
      name: z.string().min(1).max(256),
      url: embedUrl.optional(),
      icon_url: embedUrl.optional(),
    })
    .optional(),
  thumbnail: z.strictObject({ url: embedUrl }).optional(),
  image: z.strictObject({ url: embedUrl }).optional(),
  fields: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(256),
        value: z.string().min(1).max(1_024),
        inline: z.boolean().optional(),
      }),
    )
    .max(25)
    .optional(),
  footer: z
    .strictObject({ text: z.string().min(1).max(2_048), icon_url: embedUrl.optional() })
    .optional(),
});
export type RenderEmbed = z.output<typeof renderEmbedSchema>;

/** The characters Discord counts toward its 6,000-character budget. */
export function embedTextLength(embed: RenderEmbed): number {
  return [
    embed.title,
    embed.description,
    embed.author?.name,
    embed.footer?.text,
    ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
  ].reduce((sum, text) => sum + (text?.length ?? 0), 0);
}

export const renderEmbedsSchema = z
  .array(renderEmbedSchema)
  .max(MAX_EMBEDS)
  .refine(
    (embeds) => embeds.reduce((sum, embed) => sum + embedTextLength(embed), 0) <= MAX_EMBED_TEXT,
    `embeds exceed Discord's ${MAX_EMBED_TEXT}-character limit`,
  );
