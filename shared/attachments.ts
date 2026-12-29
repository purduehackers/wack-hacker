import { z } from "zod";

/** Only Discord attachment metadata crosses the authenticated binding. */
export const file = z.strictObject({
  id: z.string().regex(/^[1-9]\d{16,19}$/u),
  url: z.string().max(2048),
  mediaType: z.string().max(128),
  size: z.int().nonnegative(),
});

export type Upload = z.output<typeof file>;

/** Keep fragment order. Ignore descriptions, proxy URLs and user-supplied file paths. */
export function collectFiles(
  attachments: Iterable<{ id: string; url: string; contentType?: string | null; size: number }>,
): Upload[] {
  return Array.from(attachments, ({ id, url, contentType, size }) => ({
    id,
    url: url.length <= 2048 ? url : "",
    mediaType: (contentType?.split(";")[0]?.trim().toLowerCase() ?? "").slice(0, 128),
    size,
  }));
}
