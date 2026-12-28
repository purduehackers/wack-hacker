/**
 * @fileoverview Retry policies for transport failures and typed service errors.
 * Each caller chooses a policy based on whether it can repeat the operation safely.
 */

import { setTimeout as delay } from "node:timers/promises";

import { Result } from "better-result";

import { isRetryable, retryAfterMs } from "../errors.ts";

/** Attempts start at one. Forward the signal to each cancellable operation. */
export interface RetryContext {
  readonly attempt: number;
  readonly signal?: AbortSignal;
}

/** Both `Result.tryPromise` and `retryResult` accept the same dynamic delay policy. */
export interface RetryPolicy<E> {
  readonly signal?: AbortSignal;
  readonly retry?: {
    /** Maximum retries after the initial attempt. */
    readonly times: number;
    readonly delayMs: (error: E, context: RetryContext) => number;
    readonly shouldRetry?: (error: E, context: RetryContext) => boolean;
  };
}

/**
 * Retry operations that return a typed failure, including HTTP errors that fulfill fetch.
 * Capture transport exceptions inside each attempt with `Result.tryPromise`.
 * Cancellation during a delay preserves the last service error.
 */
export async function retryResult<T, E>(
  run: (context: RetryContext) => Promise<Result<T, E>>,
  policy: RetryPolicy<NoInfer<E>>,
): Promise<Result<T, E>> {
  const { retry, signal } = policy;
  const cancellation = signal ? { signal } : {};
  for (let attempt = 1; ; attempt++) {
    const context = { attempt, ...cancellation };
    const result = await run(context);
    if (Result.isOk(result) || !retry || attempt > retry.times || signal?.aborted) return result;
    const { error } = result;
    if (retry.shouldRetry && !retry.shouldRetry(error, context)) return result;
    const waitMs = retry.delayMs(error, context);
    const wait = await Result.tryPromise({
      try: () => delay(waitMs, undefined, cancellation),
      catch: () => error,
    });
    if (Result.isError(wait) || signal?.aborted) return result;
  }
}

/** Honor the provider's requested delay before falling back to exponential backoff. */
export const upstreamRetry: RetryPolicy<unknown> = {
  retry: {
    times: 2,
    shouldRetry: isRetryable,
    delayMs: (error, context) => retryAfterMs(error) ?? exponentialWithJitter(context.attempt),
  },
};

/** For work that is cheap to repeat and usually succeeds on the second try. */
export const quickRetry: RetryPolicy<unknown> = {
  retry: {
    times: 1,
    shouldRetry: isRetryable,
    delayMs: () => 50,
  },
};

/** Never retry. Explicit, so a call site that means it says so. */
export const noRetry: RetryPolicy<unknown> = {};

const BASE_DELAY_MS = 250;
const MAX_DELAY_MS = 5_000;

/**
 * Exponential backoff with full jitter, bounded by `MAX_DELAY_MS`.
 *
 * Full jitter — anywhere in `[0, capped]` — spreads a thundering herd better
 * than a narrow band around the target delay. `attempt` is 1-based.
 */
function exponentialWithJitter(attempt: number): number {
  const capped = Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_DELAY_MS);
  return Math.round(capped * Math.random());
}
