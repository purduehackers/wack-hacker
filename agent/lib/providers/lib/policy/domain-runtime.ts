import {
  httpStatusOf,
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../../../../shared/core/errors.ts";

type ProviderFailure = RateLimited | Transient | UpstreamError;

/** Convert provider transport errors into the same failure types as explicit tool errors. */
export function standardFailure(
  service: string,
  cause: unknown,
  operation: string,
  sanitize: (text: string) => string = String,
): ProviderFailure {
  const status = httpStatusOf(cause);
  if (status === 429) return new RateLimited({ service, retryAfterMs: 1_000 });
  if (status !== undefined && status >= 500) {
    return new Transient({ operation, detail: sanitize(String(cause)) });
  }
  return new UpstreamError({
    service,
    status: status ?? 500,
    detail: sanitize(messageOf(cause)),
  });
}
