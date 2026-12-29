import {
  InvalidInput,
  RateLimited,
  RecoveryRequired,
  Transient,
  UpstreamError,
} from "../../../shared/core/errors.ts";
import type { KnownError } from "../../../shared/core/errors.ts";

/** Transport and schema exceptions may contain provider response bodies or tokens. */
export function socialError(cause: unknown): KnownError {
  if (
    InvalidInput.is(cause) ||
    RateLimited.is(cause) ||
    RecoveryRequired.is(cause) ||
    Transient.is(cause) ||
    UpstreamError.is(cause)
  )
    return cause;
  return new Transient({
    operation: "socials",
    detail:
      "storage, parsing, or Discord request failed; check service health and channel permissions",
  });
}
