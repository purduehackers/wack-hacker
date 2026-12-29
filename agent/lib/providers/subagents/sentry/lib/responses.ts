import type { SdkResult } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { UpstreamError } from "../../../../../../shared/core/errors.ts";

/** Keep the status and operation without exposing headers or private response bodies. */
export async function sentryCall<T>(
  operation: string,
  request: Promise<SdkResult<T>>,
): Promise<Result<T, UpstreamError>> {
  const response = await Result.tryPromise({
    try: () => request,
    catch: () =>
      new UpstreamError({
        service: "Sentry",
        status: 502,
        detail: `Invalid response for ${operation}`,
      }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  const result = response.value;
  if ("error" in result) {
    const status = result.response?.status ?? 502;
    return Result.err(
      new UpstreamError({
        service: "Sentry",
        status,
        detail:
          status === 429
            ? "Sentry API rate limited. Try again in a moment."
            : `Sentry ${operation} failed`,
      }),
    );
  }
  return Result.ok(result.data);
}

/** Validate fields that the generated operations do not describe. */
export function sentryResponse<S extends z.ZodType>(
  schema: S,
  payload: unknown,
): Result<z.output<S>, UpstreamError> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    return Result.err(
      new UpstreamError({
        service: "Sentry",
        status: 502,
        detail: `Invalid response: ${z.prettifyError(parsed.error)}`,
      }),
    );
  }
  return Result.ok(parsed.data);
}

const projectIdentity = z.object({
  id: z.string().regex(/^\d+$/u).transform(Number).pipe(z.int().positive()),
});

/** Never round an ID or let a malformed response broaden the project filter. */
export function sentryProjectIdentifier(payload: unknown) {
  return sentryResponse(projectIdentity, payload).map(({ id }) => id);
}
