/** @fileoverview Exercise the Discord preview path without a GitHub account or a live gateway. */

import { expect, mock, test } from "bun:test";

import { guildId } from "@wack/discord/members.ts";
import { panic, Result } from "better-result";
import { ChannelType, Client, Message, SnowflakeUtil, type MessageReplyOptions } from "discord.js";

import { githubCodePreview } from "../../events/github-code-preview.ts";
import { createGitHubCodeClient, findGitHubCodeLinks } from "../../integrations/github-code.ts";

const base = "https://github.com/example/tools/blob/";
const link = base + "release/v1/readme.md#L2-L3";
const commit = base + "a".repeat(40) + "/file.ts#L1";

function parse(url: string) {
  return findGitHubCodeLinks(url)[0] ?? panic("Invalid test URL");
}

test("canonical public line ranges exclude hidden links and ambiguous paths", () => {
  expect(findGitHubCodeLinks([link, link, "<" + commit + ">", "`" + link + "`"].join(" "))).toEqual(
    [
      {
        url: link,
        repository: "example/tools",
        blobPath: "release/v1/readme.md",
        startLine: 2,
        endLine: 3,
      },
    ],
  );
  for (const invalid of [
    "<" + link.toUpperCase() + ">",
    link.replace("github.com", "git`hidden`hub.com"),
    link.replace("https:", "http:"),
    link.replace("github.com", "github.com.example.org"),
    link.replace("github.com", "u@github.com"),
    link.replace("release", "../main"),
    link.replace("release", "%2e%2e/main"),
    link.replace("release", "x%2Fy"),
    link.replace("release", "x%255cy"),
    link.replace("release", "x%00y"),
    link.replace("release", "x%ZZy"),
    link.replace("release", "x\\y"),
    link.replace("#", "?token=foo#"),
    link.replace("L2-L3", "L0"),
    link.replace("L2-L3", "L10-L9"),
  ])
    expect(findGitHubCodeLinks(invalid)).toEqual([]);
});

test("a private repository cannot be previewed even when the raw URL returns code", async () => {
  const request = mock(async (url: string, init: RequestInit) => {
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
    return url.startsWith("https://api.github.com/")
      ? Response.json({ private: true, visibility: "private" })
      : new Response("one\ntwo\nthree");
  });
  const github = createGitHubCodeClient({ request });
  const parsed = parse(link);
  expect((await github.preview(parsed)).unwrap()).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(
    (await github.preview({ ...parsed, repository: "unexpected/repo" })).unwrap(),
  ).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});

test("a commit cache needs a current anonymous receipt for each read", async () => {
  const request = mock(
    async (_url: string, _init: RequestInit) =>
      new Response("public", {
        headers: { ETag: "first", "Content-Type": "application/vnd.github.raw+json" },
      }),
  );
  const github = createGitHubCodeClient({ request });
  const parsed = parse(commit);
  expect((await github.preview(parsed)).unwrap()?.description).toContain("public");
  request.mockResolvedValueOnce(new Response(undefined, { status: 304 }));
  expect((await github.preview(parsed)).unwrap()?.description).toContain("public");
  expect(new Headers(request.mock.calls.at(-1)?.[1].headers).get("If-None-Match")).toBe("first");
  request.mockResolvedValueOnce(new Response(undefined, { status: 404 }));
  expect((await github.preview(parsed)).unwrap()).toBeUndefined();
});

function fixture(source = SnowflakeUtil.generate().toString(), forum = false) {
  const author = "100000000000000001";
  const channel = "100000000000000002";
  const bot = "100000000000000004";
  const client = new Client<true>({ intents: [] });
  const current = { available: true, content: link };
  const reply = mock(async (_options: MessageReplyOptions) => ({ id: "100000000000000005" }));
  const suppress = mock(async (_value: boolean) => undefined);
  const member = mock(async () => ({ id: author, pending: false }));
  const room = {
    id: channel,
    guildId,
    type: ChannelType.GuildText,
    isThread: () => false,
    guild: { id: guildId, members: { resolve: () => undefined, fetch: member } },
    permissionsFor: () => ({ has: () => current.available }),
    messages: { fetch: async () => message(current.content) },
  };
  const parent = { ...room, id: "100000000000000007", type: ChannelType.GuildForum };
  const thread = {
    ...room,
    parent,
    parentId: parent.id,
    type: ChannelType.PublicThread,
    isThread: () => true,
  };
  const resolve = (id: string) => (forum ? (id === parent.id ? parent : thread) : room);
  Object.assign(client.channels, { fetch: async (id: string) => resolve(id), resolve });
  function message(content: string): Message<true> {
    const item = Reflect.construct(Message, [
      client,
      {
        id: source,
        guild_id: guildId,
        channel_id: channel,
        type: 0,
        content,
        author: { id: author, username: "member", bot: false },
        mentions: [],
      },
    ]);
    if (!(item instanceof Message) || !item.inGuild()) return panic("Invalid test message");
    Object.assign(item, { reply, suppressEmbeds: suppress });
    return item;
  }
  const request = mock(async (url: string) =>
    url.startsWith("https://api.github.com/")
      ? Response.json({ private: false, visibility: "public" })
      : new Response("line one\nline two\nline three"),
  );
  const handler = githubCodePreview(createGitHubCodeClient({ request }));
  const renew = mock(async () => true);
  const post = message(link);
  return {
    member,
    reply,
    suppress,
    request,
    renew,
    current,
    source,
    matches: (content: string) => handler.matches?.(message(content)),
    key: handler.dedupKey?.(post),
    deliver: () => handler.handle(post, { client, botUserId: bot, isBotMention: false, renew }),
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("an old replay cannot send a second preview after the source claim expires", async () => {
  await using box = fixture("100000000000000003");
  expect(box.matches(link)).toBe(false);
  await box.deliver();
  expect(box.request).not.toHaveBeenCalled();
  expect(box.reply).not.toHaveBeenCalled();
});

test("a forum thread supports public previews only while its author has access", async () => {
  await using box = fixture(undefined, true);
  await box.deliver();
  expect(box.reply).toHaveBeenCalledTimes(1);
  expect(box.suppress).toHaveBeenCalledTimes(1);
  box.current.available = false;
  await box.deliver();
  expect(box.reply).toHaveBeenCalledTimes(1);
  expect(box.suppress).toHaveBeenCalledTimes(1);
});

test("one source identity for the router and Discord, with separate checks on both writes", async () => {
  await using box = fixture();
  expect(box.matches("hello")).toBe(false);
  expect(box.matches(link)).toBe(true);
  expect(box.key).toBe(box.source);
  expect(Result.isOk(await box.deliver())).toBe(true);
  expect(box.reply).toHaveBeenCalledTimes(1);
  expect(box.reply.mock.calls[0]?.[0]).toMatchObject({
    nonce: "code:" + box.source,
    enforceNonce: true,
    failIfNotExists: true,
    allowedMentions: { parse: [], repliedUser: false },
    embeds: [{ description: expect.stringContaining("line two") }],
  });
  expect(box.member).toHaveBeenCalledTimes(2);
  expect(box.renew).toHaveBeenCalledTimes(2);
  expect(box.suppress).toHaveBeenCalledTimes(1);
});

for (const revoke of ["membership", "source", "lease"] as const) {
  test("a stale " + revoke + " blocks the preview", async () => {
    await using box = fixture();
    if (revoke === "membership") box.current.available = false;
    if (revoke === "source") box.current.content = "edited";
    if (revoke === "lease") box.renew.mockResolvedValueOnce(false);
    await box.deliver();
    expect(box.reply).not.toHaveBeenCalled();
    expect(box.suppress).not.toHaveBeenCalled();
  });
}

test("lease loss after acknowledgement prevents suppressing the source", async () => {
  await using box = fixture();
  box.renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await box.deliver();
  expect(box.reply).toHaveBeenCalledTimes(1);
  expect(box.suppress).not.toHaveBeenCalled();
});

test("a lost acknowledgement never hides the original embed or triggers another send", async () => {
  await using box = fixture();
  box.reply.mockRejectedValueOnce(new Error("Discord unavailable"));
  expect(Result.isError(await box.deliver())).toBe(true);
  expect(box.reply).toHaveBeenCalledTimes(1);
  expect(box.suppress).not.toHaveBeenCalled();
});
