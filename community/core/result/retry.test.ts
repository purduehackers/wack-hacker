import { expect, test } from "bun:test";

import { Result } from "better-result";

import { Transient, UpstreamError } from "../../../shared/core/errors.ts";
import { quickRetry, retryResult } from "./retry.ts";

test("retryResult counts the first attempt and stops after the retry budget", async () => {
  const attempts: number[] = [];
  const delays: number[] = [];
  const failure = new Transient({ operation: "read", detail: "offline" });
  const result = await retryResult(
    async ({ attempt }) => {
      attempts.push(attempt);
      return Result.err(failure);
    },
    {
      retry: {
        times: 2,
        delayMs: (error, { attempt }) => {
          expect(error).toBe(failure);
          delays.push(attempt);
          return 0;
        },
      },
    },
  );
  expect(result).toMatchObject({ status: "error", error: failure });
  expect(attempts).toEqual([1, 2, 3]);
  expect(delays).toEqual([1, 2]);
});

test("a permanent service error stops retries immediately", async () => {
  let count = 0;
  const result = await retryResult(async () => {
    count++;
    return Result.err(new UpstreamError({ service: "test", status: 403, detail: "forbidden" }));
  }, quickRetry);
  expect(Result.isError(result)).toBe(true);
  expect(count).toBe(1);
});

test("aborting the backoff returns the original failure without another attempt", async () => {
  const controller = new AbortController();
  const failure = new Transient({ operation: "fetch", detail: "timeout" });
  let count = 0;
  const result = await retryResult(
    async ({ signal }) => {
      expect(signal).toBe(controller.signal);
      count++;
      return Result.err(failure);
    },
    {
      signal: controller.signal,
      retry: {
        times: 1,
        delayMs: () => {
          queueMicrotask(() => controller.abort());
          return 60_000;
        },
      },
    },
  );
  expect(result).toMatchObject({ status: "error", error: failure });
  expect(count).toBe(1);
});
