import { expect, test } from "bun:test";

import { Result } from "better-result";

import { enrichSocialPost, socialEmbed } from "../../../../integrations/socials/embeds.ts";
import {
  createBlogSource,
  createYouTubeSource,
} from "../../../../integrations/socials/sources/feed.ts";
import { createInstagramSource } from "../../../../integrations/socials/sources/instagram.ts";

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

test("Instagram pins one validated token and ignores provider redirect URLs", async () => {
  const requests: string[] = [];
  let reads = 0;
  const source = createInstagramSource({
    accountId,
    token: async () => Result.ok(++reads === 1 ? "fixture-token" : "other-token"),
    request: async (url, init) => {
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-token");
      expect(url.origin).toBe("https://graph.instagram.com");
      expect(url.href).not.toContain("fixture-token");
      requests.push(url.pathname);
      if (url.pathname.endsWith("/me")) return Response.json(identity);
      if (url.searchParams.get("after") === "next") return Response.json({ data: [] });
      return Response.json({
        data: [],
        paging: {
          next: "https://example.com/?access_token=fixture-token",
          cursors: { after: "next" },
        },
      });
    },
  });
  expect(await source.read(since)).toMatchObject({ status: "ok", value: [] });
  expect(reads).toBe(1);
  expect(requests).toEqual(["/v26.0/me", "/v26.0/123/media", "/v26.0/123/media"]);
});

test("Instagram rejects credential echoes and identities from another account", async () => {
  for (const username of ["other", "purduehackers"]) {
    const source = createInstagramSource({
      accountId,
      token,
      request: async (url) =>
        url.pathname.endsWith("/me")
          ? Response.json({ user_id: accountId, username })
          : Response.json({
              data: [],
              paging: { next: "page", cursors: { after: "fixture-token" } },
            }),
    });
    const result = await source.read(since);
    expect(result).toMatchObject({ status: "error", error: { _tag: "InvalidInput" } });
    expect(JSON.stringify(result)).not.toContain("fixture-token");
  }
});

test("Instagram never constructs an authenticated request from an invalid bearer token or account", async () => {
  let requests = 0;
  for (const [id, secret] of [
    [accountId, "fixture-token\n"],
    [accountId, "Bearer fixture-token"],
    [accountId, "fixture-token&extra=1"],
    ["123/../../me", "fixture-token"],
  ] as const) {
    const source = createInstagramSource({
      accountId: id,
      token: async () => Result.ok(secret),
      request: async () => {
        requests++;
        return Response.error();
      },
    });
    const result = await source.read(since);
    expect(result).toMatchObject({ status: "error", error: { _tag: "InvalidInput" } });
    expect(JSON.stringify(result)).not.toContain("fixture-token");
  }
  expect(requests).toBe(0);
});
