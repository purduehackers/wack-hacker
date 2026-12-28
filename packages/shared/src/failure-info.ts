/** @fileoverview Classify failures for retry decisions, metrics and public error messages. */
import { isPanic, isTaggedError, UnhandledException } from "better-result";
import { z } from "zod";

import { InvariantViolated, RateLimited, Transient } from "./failures.ts";

/** Only unexpected failures belong in the issue tracker. */
export function isDefect(value: unknown): boolean {
  return (
    isPanic(value) ||
    UnhandledException.is(value) ||
    InvariantViolated.is(value) ||
    !isTaggedError(value)
  );
}

/** Retry only where a later attempt could plausibly differ. */
export function isRetryable(value: unknown): boolean {
  return RateLimited.is(value) || Transient.is(value);
}

const retryDelay = z.object({
  _tag: z.literal("RateLimited"),
  retryAfterMs: z.number().nonnegative(),
});

/** Respect an upstream delay when the service provides one. */
export function retryAfterMs(value: unknown): number | undefined {
  return retryDelay.safeParse(value).data?.retryAfterMs;
}

/** Keep the set of metric dimensions finite for unrecognized failures. */
export function tagOf(value: unknown): string {
  if (isPanic(value)) return "Panic";
  if (isTaggedError(value)) return value._tag;
  return "Defect";
}

const statusSchema = z
  .union([z.number(), z.string().regex(/^\d{3}$/)])
  .pipe(z.coerce.number<number | string>().pipe(z.int().min(100).max(599)));
const httpStatus = z.object({ status: statusSchema });
const httpStatusCode = z.object({ statusCode: statusSchema });

/** SDKs can supply either status field, including numeric strings. */
export function httpStatusOf(value: unknown): number | undefined {
  return (
    httpStatus.safeParse(value).data?.status ?? httpStatusCode.safeParse(value).data?.statusCode
  );
}

/** Omit private causes and stack traces from the transport. */
export function serializeError(value: unknown) {
  return { tag: tagOf(value), message: messageOf(value) };
}

/** Tagged objects also retain their messages across dependency boundaries. */
export function messageOf(value: unknown): string {
  if (isTaggedError(value) || isPanic(value) || value instanceof Error) return value.message;
  return String(value);
}
