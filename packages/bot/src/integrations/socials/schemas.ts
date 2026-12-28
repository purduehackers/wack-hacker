import { z } from "zod";

/** Require stable IDs and HTTPS links before queueing or restoring a post. */
export const socialPostSchema = z.object({
  id: z.string().min(1),
  url: z.url({ protocol: /^https$/u }),
  title: z.string(),
  text: z.string(),
  publishedAt: z.iso.datetime({ offset: true }),
  imageUrl: z.url({ protocol: /^https$/u }).optional(),
});
