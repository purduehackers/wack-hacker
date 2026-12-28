import {
  httpStatusOf,
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "@repo/shared/errors";

export type DiscordError = RateLimited | Transient | UpstreamError;

/** Keep HTTP status codes so the renderer can distinguish rejection from an uncertain write. */
export function toDiscordError(operation: string) {
  return (cause: unknown): DiscordError => {
    const status = httpStatusOf(cause);
    const detail = messageOf(cause);
    if (status === 429) return new RateLimited({ service: "discord", retryAfterMs: 1_000 });
    if (status !== undefined && status < 500) {
      return new UpstreamError({ service: "discord", status, detail });
    }
    return new Transient({ operation, detail });
  };
}
