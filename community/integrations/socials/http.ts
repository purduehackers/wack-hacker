import { Result } from "better-result";

import {
  InvalidInput,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../../shared/core/errors.ts";
import type { KnownError } from "../../../shared/core/errors.ts";
import type { SocialFetch } from "./types.ts";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Provider bodies and transport exceptions can contain credentials. Never log them. */
export async function socialRequest(
  service: string,
  url: URL,
  request: SocialFetch = fetch,
  headers: NonNullable<RequestInit["headers"]> = {},
): Promise<Result<string, KnownError>> {
  const response = await Result.tryPromise({
    try: async (): Promise<Result<string, KnownError>> => {
      const reply = await request(url, {
        headers,
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (reply.status === 429) {
        const seconds = Number(reply.headers.get("retry-after"));
        return Result.err(
          new RateLimited({
            service,
            retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 60_000,
          }),
        );
      }
      if (reply.status >= 500) {
        return Result.err(
          new Transient({ operation: `${service} request`, detail: `HTTP ${reply.status}` }),
        );
      }
      if (!reply.ok) {
        return Result.err(
          new UpstreamError({
            service,
            status: reply.status,
            detail:
              reply.status === 401 || reply.status === 403
                ? "check account credentials and read permissions"
                : "request rejected",
          }),
        );
      }
      if (!reply.body)
        return Result.err(new InvalidInput({ subject: service, issues: ["empty response"] }));
      const buffers: Uint8Array[] = [];
      let size = 0;
      // Exiting the loop early cancels the stream, including oversized responses.
      for await (const chunk of reply.body) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) {
          return Result.err(
            new InvalidInput({ subject: service, issues: ["response exceeds 4 MiB"] }),
          );
        }
        buffers.push(chunk);
      }
      return Result.ok(new TextDecoder().decode(Buffer.concat(buffers)));
    },
    catch: () =>
      new Transient({ operation: `${service} request`, detail: "network failure or timeout" }),
  });
  return Result.flatten(response);
}
