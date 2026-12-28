import { expect, test } from "bun:test";

import { Result } from "better-result";

import { sentryCall, sentryProjectIdentifier } from "./responses.ts";

const request = new Request("https://sentry.invalid/api/0/");

test("Sentry returns the decoded payload without request metadata", async () => {
  const data = { id: "73" };
  const result = await sentryCall(
    "getProject",
    Promise.resolve({ data, request, response: Response.json(data) }),
  );
  expect(result).toEqual(Result.ok(data));
});

test("HTTP failures keep the status and omit private server details", async () => {
  const response = new Response("private data", { status: 403 });
  const result = await sentryCall(
    "getProject",
    Promise.resolve({ error: "private data", request, response }),
  );
  expect(result).toMatchObject({
    error: { service: "Sentry", status: 403, detail: "Sentry getProject failed" },
  });
});

test("an SDK transport error has no HTTP response", async () => {
  const result = await sentryCall(
    "getProject",
    Promise.resolve({ error: new TypeError("network"), request, response: undefined }),
  );
  expect(result).toMatchObject({ error: { service: "Sentry", status: 502 } });
});

test("project filters accept only positive decimal IDs within the safe integer range", () => {
  expect(sentryProjectIdentifier({ id: "73", slug: "web" })).toEqual(Result.ok(73));
  for (const payload of [
    {},
    { id: "0" },
    { id: "1e3" },
    { id: true },
    { id: "9007199254740993" },
  ]) {
    expect(sentryProjectIdentifier(payload)).toMatchObject({
      error: { service: "Sentry", status: 502 },
    });
  }
});
