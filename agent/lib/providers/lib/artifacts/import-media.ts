import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput, Transient, UpstreamError } from "../../../../../shared/core/errors.ts";
import { readMediaBody } from "../discord/media.ts";
import { MAX_ARTIFACT_BYTES, saveArtifact } from "./store.ts";
import type { ArtifactScope } from "./store.ts";

const expectedUrl = "Expected a Discord attachment HTTPS URL";

function attachmentUrl(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) ||
    !/^\/attachments\/\d+\/\d+\/[^/]+$/u.test(url.pathname)
  )
    return Result.err(new InvalidInput({ subject: "attachment URL", issues: [expectedUrl] }));
  return Result.ok(url);
}

export const attachmentUrlSchema = z
  .url()
  .refine((value) => Result.isOk(attachmentUrl(value)), expectedUrl);

const supportedMediaTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/quicktime",
  "application/pdf",
]);

/** Copy an attached file before its signed Discord URL expires. Reject redirects. */
export function importAttachment(
  url: string,
  scope: ArtifactScope,
  key: string,
  signal: AbortSignal,
) {
  return Result.gen(async function* () {
    const source = yield* attachmentUrl(url);
    const response = yield* Result.await(
      Result.tryPromise({
        try: () =>
          fetch(source, {
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          }),
        catch: () =>
          new Transient({ operation: "Download Discord attachment", detail: "Request failed" }),
      }),
    );
    if (!response.ok)
      return Result.err(
        new UpstreamError({
          service: "Discord CDN",
          status: response.status,
          detail: "Discord attachment is unavailable or its URL expired",
        }),
      );
    const mediaType = (response.headers.get("content-type") ?? "").split(";")[0] ?? "";
    if (!supportedMediaTypes.has(mediaType))
      return Result.err(
        new InvalidInput({
          subject: "media type",
          issues: ["Unsupported media type. Use PNG, JPEG, WebP, GIF, MP4, MOV or PDF."],
        }),
      );
    const body = yield* Result.await(readMediaBody(response, MAX_ARTIFACT_BYTES));
    const filename = (source.pathname.split("/").at(-1) ?? "media")
      .replaceAll(/[^\w.-]/gu, "_")
      .slice(-100);
    const saved = yield* Result.await(
      saveArtifact(scope, {
        key,
        kind: "media",
        filename,
        mediaType,
        body,
        metadata: { source: "Discord attachment" },
      }),
    );
    return Result.ok(saved);
  });
}
