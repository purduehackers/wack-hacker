import { expect, test } from "bun:test";

import { Result } from "better-result";

import { InvalidInput, messageOf } from "./errors.ts";
import { writePhackLink } from "./phack.ts";

const destination = "https://purduehackers.com/events";

test.each([
  {
    status: 200,
    body: { slug: "events", d: destination, status: "created" },
    kind: "created",
    reads: 0,
  },
  {
    status: 200,
    body: { slug: "events", d: destination, status: "existing" },
    kind: "same",
    reads: 0,
  },
  { status: 409, body: { message: "Already used" }, kind: "exists", reads: 0 },
  { status: 422, body: { message: "Invalid slug" }, kind: "invalid_request", reads: 0 },
  { status: 401, body: { message: "Unauthorized" }, kind: "error", reads: 0 },
  { status: 408, body: { message: "Timeout" }, kind: "same", reads: 1 },
  { status: 503, body: { message: "Response lost after commit" }, kind: "same", reads: 1 },
  {
    status: 200,
    body: { slug: "wrong-slug", d: destination, status: "created" },
    kind: "same",
    reads: 1,
  },
])("API result $status/$kind preserves the slug and does not repeat writes", async (scenario) => {
  let writes = 0;
  let reads = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer test-key");
      if (request.method === "POST") {
        writes += 1;
        expect(URL.parse(request.url)?.pathname).toBe("/api/links");
        const body = await Result.tryPromise({
          try: () => request.json(),
          catch: (cause) =>
            new InvalidInput({ subject: "link request", issues: [messageOf(cause)] }),
        });
        expect(body).toEqual(Result.ok({ slug: "events", destination }));
        return Response.json(scenario.body, { status: scenario.status });
      }
      reads += 1;
      expect(URL.parse(request.url)?.pathname).toBe("/api/links/events");
      return Response.json({ d: destination, v: 0 });
    },
  });
  try {
    const result = await writePhackLink({
      slug: "events",
      destination,
      token: "test-key",
      url: server.url.origin,
      signal: AbortSignal.timeout(3_000),
    });
    expect(result.kind).toBe(scenario.kind);
    expect(writes).toBe(1);
    expect(reads).toBe(scenario.reads);
  } finally {
    await server.stop(true);
  }
});

test("unavailable writes and reconciliation never claim success", async () => {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests += 1;
      return new Response("Unavailable", { status: 503 });
    },
  });
  try {
    const result = await writePhackLink({
      slug: "events",
      destination,
      token: "test-key",
      url: server.url.origin,
      signal: AbortSignal.timeout(3_000),
    });
    expect(result.kind).toBe("unverified");
    expect(requests).toBe(2);
  } finally {
    await server.stop(true);
  }
});

test("a cancelled write can still verify a conflicting destination", async () => {
  const methods: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      methods.push(request.method);
      return Response.json({ d: "https://purduehackers.com/other" });
    },
  });
  try {
    const result = await writePhackLink({
      slug: "events",
      destination,
      token: "test-key",
      url: server.url.origin,
      signal: AbortSignal.abort(),
    });
    expect(result.kind).toBe("exists");
    expect(methods).toEqual(["GET"]);
  } finally {
    await server.stop(true);
  }
});
