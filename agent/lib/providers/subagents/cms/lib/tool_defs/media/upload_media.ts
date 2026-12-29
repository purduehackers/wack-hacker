import { Result } from "better-result";
import { z } from "zod";

import { messageOf, Transient, UpstreamError } from "../../../../../../../../shared/core/errors.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { projectMedia } from "../../projections.ts";

const UPLOAD_FETCH_TIMEOUT_MS = 15_000;

export const upload_media = defineTool({
  description:
    "Upload an image from a public URL to the CMS media library. Fetches the URL, then posts to Payload's media collection with the given alt text. Returns the created media record (including its new `id` and `url`).",
  access: { risk: "write" },
  input: z.strictObject({
    url: z
      .url({ protocol: /^https?$/u })
      .describe("Publicly reachable http(s) URL to fetch the image from"),
    alt: z.string(),
    filename: z.string().optional(),
    source: z
      .enum(["manual", "hack-night", "discord-drop"])
      .optional()
      .describe("Upload source tag (default: manual)"),
    batch_id: z.string().optional(),
    discord_message_id: z.string().optional(),
    discord_user_id: z.string().optional(),
  }),
  execute: async ({
    url,
    alt,
    filename,
    source,
    batch_id,
    discord_message_id,
    discord_user_id,
  }) => {
    const result = await Result.tryPromise({
      try: async () => {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(UPLOAD_FETCH_TIMEOUT_MS),
        });
        if (!response.ok)
          return Result.err(
            new UpstreamError({
              service: "CMS image source",
              status: response.status,
              detail: response.statusText,
            }),
          );
        const blob = await response.blob();
        return Result.ok(
          new File([blob], filename ?? deriveFilenameFromUrl(url), { type: blob.type }),
        );
      },
      catch: (cause) =>
        new Transient({
          operation: "Fetch CMS image",
          detail:
            cause instanceof DOMException && cause.name === "TimeoutError"
              ? `Timed out after ${UPLOAD_FETCH_TIMEOUT_MS / 1000}s. Check the image host.`
              : messageOf(cause),
        }),
    });
    const file = Result.flatten(result);
    if (Result.isError(file)) return Result.err(file.error);
    const data = {
      alt,
      ...(source !== undefined && { source }),
      ...(batch_id !== undefined && { batchId: batch_id }),
      ...(discord_message_id !== undefined && { discordMessageId: discord_message_id }),
      ...(discord_user_id !== undefined && { discordUserId: discord_user_id }),
    };
    const created = await payload.create({
      collection: "media",
      data,
      file: file.value,
    });
    return created.map((doc) => JSON.stringify(projectMedia(doc)));
  },
});

function deriveFilenameFromUrl(url: string): string {
  const name = Result.try(() => {
    const last = new URL(url).pathname.split("/").at(-1) ?? "";
    return last.length > 0 ? decodeURIComponent(last) : "upload";
  });
  return name.unwrapOr("upload");
}
