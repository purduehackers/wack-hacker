import { expect, test } from "bun:test";

import { httpStatusOf, RateLimited, retryAfterMs, UpstreamError } from "./errors.ts";

test("HTTP failures can carry either status field, including numeric strings", () => {
  expect(
    httpStatusOf(new UpstreamError({ service: "discord", status: 413, detail: "too large" })),
  ).toBe(413);
  expect(httpStatusOf(Object.assign(new Error("missing"), { statusCode: "404" }))).toBe(404);
  expect(httpStatusOf({ status: "blocked", statusCode: 403 })).toBe(403);
  expect(httpStatusOf({ status: 429, statusCode: 500 })).toBe(429);
  for (const status of [99, 600, 500.1, "4e2", ["400"]]) {
    expect(httpStatusOf({ status })).toBeUndefined();
  }
});

test("retry delays survive transport and only apply to rate limits", () => {
  const limit = new RateLimited({ service: "discord", retryAfterMs: 2000 });
  expect(retryAfterMs(limit)).toBe(2000);
  expect(retryAfterMs({ _tag: "RateLimited", retryAfterMs: 0 })).toBe(0);
  expect(retryAfterMs({ _tag: "RateLimited", retryAfterMs: -1 })).toBeUndefined();
  expect(retryAfterMs({ _tag: "UpstreamError", retryAfterMs: 1000 })).toBeUndefined();
});
