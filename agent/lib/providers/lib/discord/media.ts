/** Read Discord CDN attachments with a hard byte limit. */

import { Result } from "better-result";

import { Transient, UpstreamError } from "../../../../../shared/core/errors.ts";

function invalidMedia(detail: string) {
  return new UpstreamError({ service: "Discord CDN", status: 502, detail });
}

async function collect(response: Response, limit: number): Promise<Result<Buffer, UpstreamError>> {
  const reader = response.body?.getReader();
  if (!reader) return Result.err(invalidMedia("Attachment has no body"));
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.length;
    if (length > limit) {
      await reader.cancel();
      return Result.err(invalidMedia(`Media exceeds ${limit} bytes`));
    }
    chunks.push(next.value);
  }
  return Result.ok(Buffer.concat(chunks));
}

/** Enforce the byte limit even when the CDN omits Content-Length. */
export async function readMediaBody(response: Response, limit: number) {
  const result = await Result.tryPromise({
    try: () => collect(response, limit),
    catch: () => new Transient({ operation: "Download Discord media", detail: "Stream failed" }),
  });
  return Result.flatten(result);
}
