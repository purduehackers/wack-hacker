/** @fileoverview A replacement gateway must verify a lost short-link write before it can retry. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { z } from "zod";

import { redisClient } from "../../gateway/community/core/redis/client.ts";
import { createPhackLinkWriter } from "../../gateway/community/integrations/phack-links.ts";

const url = process.env.REDIS_TEST_URL;
const redisTest = test.skipIf(!url);
const renew = async () => true;

function fixture() {
  const target = url && URL.parse(url);
  if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  const redisUrl = target.href;
  const destination = "https://example.invalid/" + crypto.randomUUID();
  const keys = new Set<string>();
  const posts: string[] = [];
  const reads: string[] = [];
  const state = { status: 503, visible: false, failReceipt: false };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = URL.parse(request.url)?.pathname;
      if (request.method === "POST" && path === "/api/links") {
        const body = await Result.tryPromise(() => request.json());
        if (Result.isError(body)) return panic("Missing link payload");
        const parsed = z
          .strictObject({ slug: z.string(), destination: z.literal(destination) })
          .safeParse(body.value);
        if (!parsed.success) return panic("Unexpected link payload");
        const { slug } = parsed.data;
        posts.push(slug);
        if (state.status === 200) return Response.json({ slug, d: destination, status: "created" });
        if (state.status === 409) return Response.json({ message: "Taken" }, { status: 409 });
        return Response.json({ message: "Lost acknowledgement" }, { status: 503 });
      }
      reads.push(request.method + " " + path);
      if (state.visible && path === "/api/links/" + posts.at(0))
        return Response.json({ d: destination });
      return Response.json({ message: "Unavailable" }, { status: 503 });
    },
  });

  /** Each attempt starts with a new socket so only Redis can preserve the original reservation. */
  async function attempt(slug: string, automatic = true, authorize = renew) {
    const socket = new RedisClient(redisUrl);
    using _cleanup = { [Symbol.dispose]: () => socket.close() };
    const redis = redisClient(socket);
    const writer = createPhackLinkWriter("fixture", server.url.origin, {
      eval(script, names, args) {
        if (state.failReceipt && posts.length > 0)
          return socket.eval("return redis.error_reply('lost receipt')", 0);
        for (const key of names) keys.add(key);
        return redis.eval(script, names, args);
      },
    });
    return await writer.create(slug, destination, automatic, authorize);
  }

  return {
    attempt,
    destination,
    posts,
    reads,
    state,
    origin: server.url.origin,
    redisUrl,
    async [Symbol.asyncDispose]() {
      await server.stop(true);
      if (keys.size === 0) return;
      const socket = new RedisClient(redisUrl);
      using _cleanup = { [Symbol.dispose]: () => socket.close() };
      await socket.del(...keys);
    },
  };
}

redisTest(
  "two concurrent commands for a random link reserve one slug and send one POST",
  async () => {
    await using box = fixture();
    const results = await Promise.all([box.attempt("random01"), box.attempt("random02")]);
    expect(box.posts).toHaveLength(1);
    const [slug = ""] = box.posts;
    expect(["random01", "random02"]).toContain(slug);
    for (const outcome of results)
      expect(outcome).toMatchObject({ value: { kind: "unverified", slug } });
  },
);

redisTest(
  "after a lost POST new workers check the original slug until its destination is visible",
  async () => {
    await using box = fixture();
    const slug = "random01";
    const read = "GET /api/links/" + slug;
    const unknown = { value: { kind: "unverified", slug } };
    expect(await box.attempt(slug)).toMatchObject(unknown);
    expect(await box.attempt("random02")).toMatchObject(unknown);
    expect(box.reads).toEqual([read, read]);
    box.state.visible = true;
    expect(await box.attempt("random03")).toMatchObject({ value: { kind: "same", slug } });
    expect(box.reads).toEqual([read, read, read]);
    expect(await box.attempt("random04")).toMatchObject({ value: { kind: "same", slug } });
    expect(box.posts).toEqual([slug]);
    expect(box.reads.every((request) => request === read)).toBe(true);
  },
);

redisTest(
  "a failed receipt write leaves the original reservation available for reconciliation",
  async () => {
    await using box = fixture();
    const slug = "random01";
    box.state.status = 200;
    box.state.failReceipt = true;
    expect(await box.attempt(slug)).toMatchObject({ value: { kind: "unverified", slug } });
    box.state.failReceipt = false;
    box.state.visible = true;
    expect(await box.attempt("random02")).toMatchObject({ value: { kind: "same", slug } });
    expect(box.posts).toEqual([slug]);
    expect(box.reads).toEqual(["GET /api/links/" + slug]);
  },
);

redisTest("an explicit retry of an uncertain random slug is read-only", async () => {
  await using box = fixture();
  const slug = "random01";
  const unknown = { value: { kind: "unverified", slug } };
  expect(await box.attempt(slug)).toMatchObject(unknown);
  expect(await box.attempt(slug, false)).toMatchObject(unknown);
  box.state.visible = true;
  expect(await box.attempt(slug, false)).toMatchObject({ value: { kind: "same", slug } });
  expect(box.posts).toEqual([slug]);
  expect(box.reads).toEqual(Array.from({ length: 3 }, () => "GET /api/links/" + slug));
});

redisTest("a Redis claim failure or revoked authority stops the provider call", async () => {
  await using box = fixture();
  const socket = new RedisClient(box.redisUrl);
  using _cleanup = { [Symbol.dispose]: () => socket.close() };
  const broken = createPhackLinkWriter("fixture", box.origin, {
    eval: () => socket.eval("return redis.error_reply('claim failed')", 0),
  });
  expect(Result.isError(await broken.create("random01", box.destination, true, renew))).toBe(true);
  expect(Result.isError(await box.attempt("random02", true, async () => false))).toBe(true);
  expect(box.posts).toEqual([]);
  expect(box.reads).toEqual([]);
});

redisTest("a definitive 409 permits an automatic retry with a fresh slug", async () => {
  await using box = fixture();
  box.state.status = 409;
  expect(await box.attempt("random01")).toMatchObject({
    value: { kind: "exists", slug: "random01" },
  });
  box.state.status = 200;
  expect(await box.attempt("random02")).toMatchObject({
    value: { kind: "created", slug: "random02" },
  });
  expect(box.posts).toEqual(["random01", "random02"]);
  expect(box.reads).toEqual([]);
});
