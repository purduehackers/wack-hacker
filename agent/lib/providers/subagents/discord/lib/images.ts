import { Result } from "better-result";

import { UpstreamError } from "../../../../../../shared/core/errors.ts";

const IMAGE_TIMEOUT_MS = 15_000;
export const EVENT_IMAGE_MAX_BYTES = 8 * 1_024 * 1_024;

function imageFailure(status: number, detail: string) {
  return new UpstreamError({ service: "image-source", status, detail });
}

/** Limit the bytes we read even if the server omits Content-Length. */
export async function download<const T extends string>(
  url: string,
  maxBytes: number,
  accepted: readonly T[],
): Promise<Result<{ bytes: Buffer; contentType: T }, UpstreamError>> {
  const result = await Result.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        redirect: "follow",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return Result.err(imageFailure(response.status, "image could not be fetched"));
      }
      const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      const contentType = accepted.find((type) => type === mime);
      if (contentType === undefined) {
        await response.body?.cancel();
        return Result.err(imageFailure(415, "unsupported image content type"));
      }
      if (Number(response.headers.get("content-length")) > maxBytes) {
        await response.body?.cancel();
        return Result.err(imageFailure(413, "image exceeds the size limit"));
      }
      if (!response.body) return Result.err(imageFailure(502, "image is empty"));
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) return Result.err(imageFailure(413, "image exceeds the size limit"));
        parts.push(chunk);
      }
      if (size === 0) return Result.err(imageFailure(502, "image is empty"));
      return Result.ok({ bytes: Buffer.concat(parts, size), contentType });
    },
    catch: () => imageFailure(502, "image could not be fetched"),
  });
  return Result.flatten(result);
}

/** Encode an image for Discord's JSON API. */
export async function imageDataUri(
  url: string,
  maxBytes = 256 * 1_024,
): Promise<Result<string, UpstreamError>> {
  const image = await download(url, maxBytes, [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ]);
  return image.map(
    ({ bytes, contentType }) => `data:${contentType};base64,${bytes.toString("base64")}`,
  );
}
