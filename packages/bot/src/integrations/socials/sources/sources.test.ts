import { expect, test } from "bun:test";

import { Result } from "better-result";

import { createInstagramCredentials } from "../credentials.ts";
import { enrichSocialPost, socialEmbed } from "../embeds.ts";
import { createBlogSource, createYouTubeSource } from "./feed.ts";
import { createInstagramSource } from "./instagram.ts";

const since = new Date("2026-10-10T12:00:00Z");
const accountId = "123";
const identity = { user_id: accountId, username: "purduehackers" };
const token = async () => Result.ok("fixture-token");

test("YouTube validates the channel ID and extracts the stable video ID", async () => {
  const feed = (channel: string) =>
    createYouTubeSource(
      async () =>
        new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"><id>yt:channel:${channel}</id>
    <entry><title>Hack Night</title><link href="https://www.youtube.com/watch?v=demo"/>
    <published>2026-10-10T12:00:00Z</published></entry></feed>`,
        ),
    );
  expect(await feed("aiaDVdWSIhv0sIzdiA0l2w").read(since)).toMatchObject({
    status: "ok",
    value: [{ id: "demo", title: "Hack Night" }],
  });
  expect(await feed("other").read(since)).toMatchObject({
    status: "error",
    error: { _tag: "InvalidInput", issues: ["unexpected channel identity"] },
  });
});

test("the transport rejects oversized feeds before parsing the XML", async () => {
  const source = createBlogSource(async () => new Response("a".repeat(4 * 1024 * 1024 + 1)));
  expect(await source.read(since)).toMatchObject({
    status: "error",
    error: { _tag: "InvalidInput", issues: ["response exceeds 4 MiB"] },
  });
});

test("the feed parser rejects malformed XML", async () => {
  const source = createBlogSource(async () => new Response("<invalid>"));
  expect(await source.read(since)).toMatchObject({
    status: "error",
    error: { _tag: "InvalidInput", issues: ["invalid RSS/Atom"] },
  });
});

test("a blog post keeps its caption on preview failure and resolves relative images", async () => {
  const source = createBlogSource(
    async () =>
      new Response(`<rss version="2.0"><channel>
    <item><title>One</title><link>https://blog.purduehackers.com/one/</link>
    <pubDate>Sat, 10 Oct 2026 12:00:00 GMT</pubDate><description>A demo</description></item>
  </channel></rss>`),
  );
  const result = await source.read(since);
  expect(result.status).toBe("ok");
  if (Result.isError(result)) return;
  const [post] = result.value;
  expect(post).toBeDefined();
  if (!post) return;
  const fallback = await enrichSocialPost(
    source,
    post,
    async () => new Response("", { status: 503 }),
  );
  expect(socialEmbed(source, fallback)).toMatchObject({ title: "ONE", description: "A demo" });
  const preview = await enrichSocialPost(
    source,
    post,
    async () => new Response('<meta property="og:image" content="cover.jpg">'),
  );
  expect(socialEmbed(source, preview).image?.url).toBe("https://blog.purduehackers.com/cover.jpg");
});

test("Instagram rate limits preserve retry timing and redact provider bodies", async () => {
  const source = createInstagramSource({
    accountId,
    token,
    request: async () =>
      new Response("fixture-token", { status: 429, headers: { "retry-after": "90" } }),
  });
  const result = await source.read(since);
  expect(result).toMatchObject({
    status: "error",
    error: { _tag: "RateLimited", retryAfterMs: 90_000 },
  });
  expect(JSON.stringify(result)).not.toContain("fixture-token");
});

test("a failed stream cannot leak the provider's error message", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new TypeError("fixture-token"));
    },
  });
  const source = createInstagramSource({
    accountId,
    token,
    request: async () => new Response(body),
  });
  const result = await source.read(since);
  expect(result).toMatchObject({ status: "error", error: { _tag: "Transient" } });
  expect(JSON.stringify(result)).not.toContain("fixture-token");
});

test("Instagram stops if a cursor repeats before the previous checkpoint", async () => {
  const paths: string[] = [];
  const source = createInstagramSource({
    accountId,
    token,
    request: async (url) => {
      paths.push(url.pathname);
      if (url.pathname.endsWith("/me")) return Response.json(identity);
      return Response.json({ data: [], paging: { next: "more", cursors: { after: "same" } } });
    },
  });
  expect(await source.read(since)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
  expect(paths).toHaveLength(3);
});

test("Instagram includes the full page across the checkpoint", async () => {
  const source = createInstagramSource({
    accountId,
    token,
    request: async (url) => {
      if (url.pathname.endsWith("/me")) return Response.json(identity);
      const id = url.searchParams.get("after") ?? "first";
      const data = [
        {
          id,
          permalink: `https://www.instagram.com/reel/${id}/`,
          timestamp: id === "first" ? "2026-10-10T12:00:00+0000" : "2026-10-10T10:00:00+0000",
          media_type: "VIDEO",
          thumbnail_url: "https://example.com/preview.jpg",
        },
      ];
      return Response.json({ data, paging: { next: "more", cursors: { after: "second" } } });
    },
  });
  expect(await source.read(since)).toMatchObject({
    status: "ok",
    value: [{ id: "first" }, { id: "second", imageUrl: "https://example.com/preview.jpg" }],
  });
});

test("Instagram refresh reports a changed credential without retrying the write", async () => {
  const writes: (string | number)[][] = [];
  const credentials = createInstagramCredentials({
    namespace: "fixture",
    accountId,
    bootstrapToken: "initial",
    redis: {
      get: async () => ({ revision: "v1", token: "existing", refreshAt: 0 }),
      set: async () => "OK",
      eval: async (_script, _keys, args) => {
        writes.push(args);
        return 0;
      },
    },
    request: async (url) => {
      if (url.pathname.endsWith("/me")) return Response.json(identity);
      if (url.searchParams.get("access_token") !== "existing")
        return new Response("", { status: 403 });
      return Response.json({ access_token: "new", expires_in: 60_000 });
    },
  });
  expect(await credentials.refresh()).toMatchObject({
    status: "error",
    error: { _tag: "Transient" },
  });
  expect(writes).toHaveLength(1);
  expect(writes[0]?.[0]).toBe("v1");
  expect(writes[0]?.[1]).toContain('"token":"new"');
});
