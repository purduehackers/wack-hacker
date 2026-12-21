import { expect, test, setSystemTime } from "bun:test";
import { createHmac } from "node:crypto";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { ChannelType, type ThreadChannel } from "discord.js";

import {
  ANNOUNCEMENT_THREAD,
  collectThread,
  bridgeFor,
  previewConfig,
  PREVIEW_END,
  allowedReactor,
  commitEvents,
  isMarker,
  reconcile,
  signedRequest,
  welcomeMessage,
} from "./commit-overflow.ts";

const bridge = { secret: "a".repeat(32), optedOut: async () => false };

test("the welcome links the builder's portfolio and shows the 6 am reset in local time", () => {
  const text = welcomeMessage("ray");
  expect(text.startsWith("Welcome to Commit Overflow! 🌲")).toBe(true);
  expect(text).toContain("Days reset at <t:1797850800:t> in your timezone!");
  expect(text).toContain("[your portfolio](https://commit.purduehackers.com/@ray)!");
  expect(new Date(1_797_850_800_000).toISOString()).toBe("2026-12-21T11:00:00.000Z");
});

test("the winter forum has an explicit opt-in and known green markers", () => {
  expect(commitEvents(undefined)).toHaveLength(0);
  expect(commitEvents(bridge).map((e) => e.kind)).toEqual([
    "threadCreate",
    "threadDelete",
    "message",
    "messageUpdate",
    "messageDelete",
    "reactionAdd",
    "reactionRemove",
  ]);
  expect(isMarker("🟩", undefined)).toBe(true);
  expect(isMarker("gh_green_square", "1054579874616066068")).toBe(true);
  expect(isMarker("gh_green_square", "bogus")).toBe(false);
  expect(isMarker("✅", undefined)).toBe(false);
  expect(allowedReactor("maker", "maker", [])).toBe(true);
  expect(allowedReactor("other", "maker", [])).toBe(false);
  expect(allowedReactor("helper", "maker", [DISCORD_IDS.roles.ORGANIZER])).toBe(true);
  expect(allowedReactor("helper", "maker", [DISCORD_IDS.roles.HACK_BISHOP])).toBe(true);
});
test("signs exact bytes and the timestamp", () => {
  const body = JSON.stringify({ content: "a 🟩" });
  const request = signedRequest(body, "sample", 1_800_000_000_000);
  expect(request.headers["x-commit-time"]).toBe("1800000000000");
  expect(request.headers["x-commit-signature"]).toBe(
    createHmac("sha256", "sample")
      .update("1800000000000." + body)
      .digest("hex"),
  );
});
function isPublicThread(value: { type: ChannelType }): value is ThreadChannel {
  return (
    value.type === ChannelType.PublicThread &&
    "messages" in value &&
    "guild" in value &&
    "send" in value
  );
}
function forumThread(parentId: string = DISCORD_IDS.channels.COMMIT_OVERFLOW, id = "topic") {
  const actions: string[] = [];
  const log = (s: string) => actions.push(s);
  const roles = new Set<string>();
  const guild = {
    members: {
      fetch: async () => ({
        roles: {
          cache: roles,
          add: (id: string) => {
            roles.add(id);
            log("role:" + id);
          },
        },
      }),
    },
  };
  const post = (id: string, author: string, reactor?: string) => {
    const cache = new Map<string, unknown>();
    if (reactor)
      cache.set("🟩", {
        emoji: { name: "🟩" },
        users: { fetch: async () => new Map([[reactor, { id: reactor, bot: false }]]) },
      });
    if (id === "removed")
      cache.set("✅", {
        emoji: { name: "✅" },
        me: true,
        users: {
          remove: () => {
            cache.delete("✅");
            log("removed");
          },
        },
      });
    return {
      id,
      author: {
        id: author,
        username: author,
        avatar: (author === "maker" ? "a" : "b").repeat(32),
        bot: false,
      },
      guild,
      createdTimestamp: 1,
      attachments: new Map(),
      cleanContent: "body " + id,
      reference: { messageId: id === "reply" ? "published" : undefined },
      reactions: { cache },
      react: () => {
        log("ack:" + id);
        cache.set("✅", { emoji: { name: "✅" }, me: true });
      },
    };
  };
  const published = post("published", "maker", "maker");
  const messages = new Map<string, unknown>();
  for (const entry of [
    post(id, "maker", "maker"),
    published,
    post("tooEarly", "maker", "maker"),
    post("reply", "another", "maker"),
    post("unmarked", "maker"),
    post("removed", "maker"),
    post("stranger", "maker", "another"),
  ])
    messages.set(entry.id, entry);
  const thread = {
    id,
    guild,
    guildId: DISCORD_GUILD_ID,
    ownerId: "maker",
    name: "My project",
    parentId,
    type: ChannelType.PublicThread,
    client: { user: { id: "bot" } },
    messages: { fetch: async () => messages },
    send: ({ content }: { content: string }) => {
      log("welcome");
      const note = {
        author: { id: "bot", bot: true },
        content,
        pinned: false,
        pin: () => {
          note.pinned = true;
          log("pin");
        },
      };
      messages.set("welcome", note);
      return note;
    },
  };
  // The gateway supplies a Discord.js channel. Narrow the fixture at the same boundary.
  if (!isPublicThread(thread)) throw new Error("Invalid forum fixture");
  return { thread, actions, unmark: () => published.reactions.cache.clear() };
}
test("only publishes owner updates with an approved marker, then acknowledges accepted messages and enrolls once", async () => {
  const { thread, actions } = forumThread();
  const snapshots: unknown[] = [];
  const publish = async (_secret: string, data: unknown) => {
    snapshots.push(data);
    return { state: "ok" as const, handle: "maker", accepted: ["published"] };
  };
  await reconcile(thread, bridge, false, publish);
  expect(snapshots[0]).toMatchObject({
    thread: "topic",
    owner: "maker",
    avatarHash: "a".repeat(32),
    posts: [
      { message: "published", content: "body published", replies: 1 },
      { message: "tooEarly", replies: 0 },
    ],
  });
  expect(actions).toEqual([
    "ack:published",
    "removed",
    "role:" + DISCORD_IDS.roles.COMMIT_OVERFLOW,
    "welcome",
    "pin",
  ]);
  await reconcile(thread, bridge, false, publish);
  expect(actions.slice(5)).toEqual([]);
  await reconcile(thread, bridge, true, publish);
  expect(snapshots.at(-1)).toMatchObject({ deleted: true, posts: [] });
  await reconcile(forumThread("other").thread, bridge, false, publish);
  expect(snapshots.length).toBe(3);
});
test("a duplicate thread has no Discord side effects", async () => {
  const { thread, actions } = forumThread();
  await reconcile(thread, bridge, false, async () => ({ state: "duplicate" }));
  expect(actions).toHaveLength(0);
});

test("a global opt-out prevents any publication or enrollment", async () => {
  const { thread, actions } = forumThread();
  await reconcile(thread, { ...bridge, optedOut: async () => true }, false, async () => {
    throw new Error("should not send");
  });
  expect(actions).toHaveLength(0);
});

test("the announcement belongs to an organizer without using up their project", async () => {
  const notice = forumThread(DISCORD_IDS.channels.COMMIT_OVERFLOW, ANNOUNCEMENT_THREAD);
  expect(await collectThread(notice.thread, bridge.optedOut)).toBeUndefined();
  expect(notice.actions).toHaveLength(0);
});
test("the preview reader gets the same marked posts without Discord writes", async () => {
  const { thread, actions } = forumThread();
  const collected = await collectThread(thread, bridge.optedOut);
  expect(collected?.snapshot).not.toHaveProperty("handle");
  expect(collected?.snapshot.posts.map((p) => p.message)).toEqual(["published", "tooEarly"]);
  expect(actions).toHaveLength(0);
});

test("a preview publishes marks and unmarks only for the selected owner and project, with zero Discord writes", async () => {
  setSystemTime(new Date(PREVIEW_END - 60_000));
  try {
    const { thread, actions, unmark } = forumThread();
    const preview = {
      owner: "maker",
      thread: thread.id,
      secret: "p".repeat(32),
      access: "x".repeat(32),
      origin: "https://commit-overflow-website-git-test-purdue-hackers.vercel.app",
    };
    const target = bridgeFor(undefined, preview, bridge.optedOut);
    if (!target) throw new Error("Preview did not start");
    const frames: unknown[] = [];
    const publish = async (secret: string, snapshot: unknown, config?: unknown) => {
      expect(secret).toBe(preview.secret);
      expect(config).toBe(preview);
      frames.push(snapshot);
      return { state: "ok" as const, handle: "builder", accepted: ["published"] };
    };
    await reconcile(thread, target, false, publish);
    expect(frames[0]).toMatchObject({ posts: [{ message: "published" }, { message: "tooEarly" }] });
    unmark();
    await reconcile(thread, target, false, publish);
    expect(frames[1]).toMatchObject({ posts: [{ message: "tooEarly" }] });
    await reconcile(
      forumThread(DISCORD_IDS.channels.COMMIT_OVERFLOW, "other").thread,
      target,
      false,
      publish,
    );
    await reconcile(thread, { ...target, preview: { ...preview, owner: "other" } }, false, publish);
    expect(bridgeFor(bridge.secret, preview, bridge.optedOut)?.preview).toBeUndefined();
    setSystemTime(new Date(PREVIEW_END));
    expect(bridgeFor(undefined, preview, bridge.optedOut)).toBeUndefined();
    await reconcile(thread, target, false, publish);
    expect(frames).toHaveLength(2);
    expect(actions).toHaveLength(0);
  } finally {
    setSystemTime();
  }
});
test("preview credentials are only sent to a protected Commit Overflow branch", () => {
  const options = {
    owner: "800000000000000000",
    thread: "900000000000000000",
    secret: "a".repeat(32),
    access: "b".repeat(32),
  };
  const parse = (origin: string) =>
    previewConfig.safeParse(JSON.stringify({ ...options, origin })).success;
  expect(parse("https://commit-overflow-website-git-test-purdue-hackers.vercel.app")).toBe(true);
  expect(parse("https://commit.purduehackers.com")).toBe(false);
  expect(
    parse("https://commit-overflow-website-git-test-purdue-hackers.vercel.app.example.com"),
  ).toBe(false);
});
