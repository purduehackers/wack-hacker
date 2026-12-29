import { expect, test, setSystemTime } from "bun:test";
import { createHmac } from "node:crypto";

import { panic, Result } from "better-result";
import { ChannelType, type ThreadChannel } from "discord.js";

import type { SaveGrant } from "../../shared/core/commit-overflow.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import { commitCredential, commitEnabled } from "../commit.ts";
import {
  ANNOUNCEMENT_THREAD,
  collectThread,
  bridgeFor,
  previewConfig,
  PREVIEW_END,
  allowedReactor,
  commitEvents,
  commitSchedule,
  isMarker,
  reconcile,
  signedRequest,
  welcomeMessage,
  type SaveGrantReader,
} from "./commit-overflow.ts";

const bridge = { secret: "a".repeat(32), optedOut: async () => false };

test("Commit Overflow never signs with Discord or Redis credentials", () => {
  const app = { DISCORD_BOT_TOKEN: "b".repeat(60), REDIS_URL: "c".repeat(32) };
  expect(commitCredential(app, bridge.secret)).toBe(bridge.secret);
  expect(commitCredential(app, app.DISCORD_BOT_TOKEN)).toBeUndefined();
  expect(commitCredential(app, app.REDIS_URL)).toBeUndefined();
  expect(commitCredential(app, "short")).toBeUndefined();
});

test("a working command credential never enables a forum outside the pilot", () => {
  const forum = DISCORD_IDS.channels.COMMIT_OVERFLOW;
  const active = { DISCORD_CHANNEL_IDS: [forum], ORGANIZER_CHANNEL_IDS: [] };
  expect(commitEnabled(active, bridge.secret)).toBe(true);
  expect(commitEnabled(active, undefined)).toBe(false);
  expect(commitEnabled(active, " ".repeat(32))).toBe(false);
  expect(
    commitEnabled({ ...active, DISCORD_CHANNEL_IDS: ["1285816997636079706"] }, bridge.secret),
  ).toBe(false);
  expect(commitEnabled({ ...active, ORGANIZER_CHANNEL_IDS: [forum] }, bridge.secret)).toBe(false);
  for (const mode of ["off", "shadow"] as const)
    expect(
      commitEnabled({ ...active, COMMUNITY_CHANNEL_MODES: { [forum]: mode } }, bridge.secret),
    ).toBe(false);
});

test("the welcome links the builder's portfolio and shows the 6 am reset in local time", () => {
  const text = welcomeMessage("ray");
  expect(text.startsWith("Welcome to Commit Overflow! 🌲\n")).toBe(true);
  expect(text).toContain("The day resets at <t:1797850800:t> in your timezone!");
  expect(text).toContain("[portfolio](https://commit.purduehackers.com/@ray)");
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
function fakeGuild(log: (s: string) => void) {
  const roles = new Set<string>();
  return {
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
}
function forumThread(parentId: string = DISCORD_IDS.channels.COMMIT_OVERFLOW, id = "topic") {
  const threadId = id;
  const actions: string[] = [];
  const log = (s: string) => actions.push(s);
  const guild = fakeGuild(log);
  const post = (id: string, author: string, reactor?: string) => {
    const cache = new Map<string, unknown>();
    if (reactor)
      cache.set("🟩", {
        emoji: { name: "🟩" },
        users: {
          fetch: async () => new Map([[reactor, { id: reactor, bot: reactor === "bot" }]]),
        },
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
      client: { user: { id: "bot" } },
      channelId: threadId,
      createdTimestamp: 1,
      attachments: new Map(),
      cleanContent: "body " + id,
      content: "body " + id,
      messageSnapshots: new Map(),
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
    post("saved", "maker", "bot"),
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
  if (!isPublicThread(thread)) panic("Invalid forum fixture");
  return { thread, actions, messages, post, unmark: () => published.reactions.cache.clear() };
}
async function readSnapshot(thread: ThreadChannel, grant?: SaveGrantReader) {
  const collected = await collectThread(thread, bridge.optedOut, false, grant);
  if (collected.isErr()) panic(collected.error.message);
  if (!collected.value || !("mentions" in collected.value.snapshot)) panic("Missing snapshot");
  return collected.value.snapshot;
}
async function expectReconciled(...args: Parameters<typeof reconcile>) {
  expect(await reconcile(...args)).toEqual(Result.ok());
}
test("snapshots resolve only published mentions and rebuild after edits", async () => {
  const { thread, messages, post } = forumThread();
  let lookups = 0;
  const channel = (visible: boolean, guildId: string = DISCORD_GUILD_ID, isThread = false) => ({
    name: "general",
    guildId,
    isThread: () => isThread,
    permissionsFor: () => ({ has: () => visible }),
  });
  Object.assign(thread.guild.members, { cache: new Map([["1", { displayName: "Nick" }]]) });
  Object.assign(thread.guild, {
    id: DISCORD_GUILD_ID,

    roles: {
      everyone: {},
      cache: new Map([
        ["4", { name: "Gold", color: 255, hexColor: "#0000ff" }],
        ["5", { name: "Plain", color: 0, hexColor: "#000000" }],
      ]),
    },
    channels: {
      cache: new Map([
        ["6", channel(true)],
        ["7", channel(false)],
        ["8", channel(true, "other")],
        ["9", channel(true, DISCORD_GUILD_ID, true)],
        [
          "10",
          {
            ...channel(true),
            permissionsFor: () => {
              panic("unavailable");
            },
          },
        ],
      ]),
    },
  });
  const accounts = new Map([
    ["2", { username: "Account", globalName: "Global" }],
    ["3", { username: "Account", globalName: undefined }],
  ]);
  const users = {
    get: (id: string) => {
      lookups++;
      return accounts.get(id);
    },
  };
  const update = Object.assign(post("published", "maker", "maker"), {
    content: "<@1> <@!2> <@3> <#10> <#6> <#7> <#8> <#9> <@&4> <@&5> <@&99> <#99> <@99>",
    mentions: { users },
    client: { users: { cache: new Map() } },
  });
  const second = Object.assign(post("tooEarly", "maker", "maker"), {
    content: "<@!1> <@2> <#6> <@&4>",
    mentions: { users },
  });
  messages.set(update.id, update);
  messages.set(second.id, second);
  const snapshot = await readSnapshot(thread);
  expect(snapshot.posts.find((entry) => entry.message === update.id)?.content).toBe(update.content);
  expect(snapshot.mentions).toEqual({
    users: { "1": "Nick", "2": "Global", "3": "Account" },
    channels: { "6": "general" },
    roles: { "4": { name: "Gold", color: "#0000ff" }, "5": { name: "Plain" } },
  });
  expect(lookups).toBe(3);
  update.content = "edited";
  second.content = "no mentions";
  expect((await readSnapshot(thread)).mentions).toEqual({ users: {}, channels: {}, roles: {} });
});

test("a forwarded update publishes the snapshot text and files", async () => {
  const { thread, messages, post } = forumThread();
  const forwarded = post("forwarded", "maker", "maker");
  forwarded.cleanContent = "";
  forwarded.content = "";
  forwarded.messageSnapshots = new Map([
    [
      "original",
      {
        cleanContent: "first commit from the original channel",
        content: "first commit from the original channel",
        attachments: new Map([
          [
            "shot",
            {
              contentType: "image/png",
              description: undefined,
              name: "editor.png",
              url: "https://cdn.discordapp.com/attachments/1/2/editor.png",
            },
          ],
        ]),
      },
    ],
  ]);
  messages.set(forwarded.id, forwarded);
  const snapshot = await readSnapshot(thread);
  expect(snapshot.posts).toContainEqual(
    expect.objectContaining({
      message: "forwarded",
      content: "first commit from the original channel",
      attachments: [
        {
          type: "image",
          alt: "editor.png",
          url: "https://cdn.discordapp.com/attachments/1/2/editor.png",
        },
      ],
    }),
  );
});
test("a forwarded update keeps a comment and ignores a repeated file", async () => {
  const { thread, messages, post } = forumThread();
  const forwarded = post("forwarded", "maker", "maker");
  forwarded.cleanContent = "reposting this";
  forwarded.content = "reposting this";
  forwarded.attachments = new Map([
    [
      "shot",
      {
        contentType: "image/png",
        description: "editor",
        name: "editor.png",
        url: "https://cdn.discordapp.com/attachments/1/2/editor.png?ex=fresh",
      },
    ],
  ]);
  forwarded.messageSnapshots = new Map([
    [
      "original",
      {
        cleanContent: "original progress",
        content: "original progress",
        attachments: new Map([
          [
            "shot",
            {
              contentType: "image/png",
              description: undefined,
              name: "editor.png",
              url: "https://cdn.discordapp.com/attachments/1/2/editor.png",
            },
          ],
        ]),
      },
    ],
  ]);
  messages.set(forwarded.id, forwarded);
  const snapshot = await readSnapshot(thread);
  expect(snapshot.posts.find((p) => p.message === "forwarded")).toMatchObject({
    content: "reposting this\noriginal progress",
    attachments: [
      {
        type: "image",
        alt: "editor",
        url: "https://cdn.discordapp.com/attachments/1/2/editor.png?ex=fresh",
      },
    ],
  });
});
test("only publishes owner updates with an approved marker, then acknowledges accepted messages and enrolls once", async () => {
  const { thread, actions } = forumThread();
  const snapshots: unknown[] = [];
  const publish = async (_secret: string, data: unknown) => {
    snapshots.push(data);
    return Result.ok({ state: "ok" as const, handle: "maker", accepted: ["published"] });
  };
  await expectReconciled(thread, bridge, false, publish);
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
  await expectReconciled(thread, bridge, false, publish);
  expect(actions.slice(5)).toEqual([]);
  await expectReconciled(thread, bridge, true, publish);
  expect(snapshots.at(-1)).toMatchObject({ deleted: true, posts: [] });
  await expectReconciled(forumThread("other").thread, bridge, false, publish);
  expect(snapshots.length).toBe(3);
});
test("the bot's marker publishes only a post its owner or a moderator asked it to save", async () => {
  const { thread } = forumThread();
  const saved: SaveGrant = { by: "maker", owner: "maker", thread: "topic", at: 1 };
  const only = (grant: SaveGrant, ids = ["saved"]): SaveGrantReader => {
    const byMessage = new Map(ids.map((id) => [id, grant]));
    return async (message) => byMessage.get(message);
  };
  // "unmarked" has a grant but no bot reaction, so the grant alone publishes nothing.
  const granted = only(saved, ["saved", "unmarked"]);
  const posts = async (grant?: SaveGrantReader) =>
    (await readSnapshot(thread, grant)).posts.map((p) => p.message);
  expect(await posts()).toEqual(["published", "tooEarly"]);
  expect(await posts(granted)).toEqual(["published", "tooEarly", "saved"]);
  // A member without a moderator role cannot save someone else's post.
  expect(await posts(only({ ...saved, by: "another" }))).toEqual(["published", "tooEarly"]);
  // A grant for another thread or owner does not transfer.
  expect(await posts(only({ ...saved, thread: "elsewhere" }))).toEqual(["published", "tooEarly"]);
  expect(await posts(only({ ...saved, owner: "another" }))).toEqual(["published", "tooEarly"]);
  expect(await posts(only({ ...saved, at: Date.now() + 60_000 }))).toEqual([
    "published",
    "tooEarly",
  ]);
  expect(await posts(only({ ...saved, at: 0 }))).toEqual(["published", "tooEarly"]);
  const delegated = bridgeFor("a".repeat(32), undefined, bridge.optedOut, granted);
  if (!delegated) panic("A configured secret always yields a bridge");
  const snapshots: unknown[] = [];
  await expectReconciled(thread, delegated, false, async (_s, data) => {
    snapshots.push(data);
    return Result.ok({ state: "duplicate" as const });
  });
  expect(snapshots[0]).toMatchObject({
    posts: [{ message: "published" }, { message: "tooEarly" }, { message: "saved" }],
  });
});
test("a duplicate thread has no Discord side effects", async () => {
  const { thread, actions } = forumThread();
  await expectReconciled(thread, bridge, false, async () =>
    Result.ok({ state: "duplicate" as const }),
  );
  expect(actions).toHaveLength(0);
});

test("a missing history cursor stops publication before any Discord changes", async () => {
  const { thread, actions, messages, post } = forumThread();
  while (messages.size < 100) {
    const id = String(messages.size);
    messages.set(id, post(id, "maker"));
  }
  Object.assign(messages, { lastKey: () => undefined });
  let sent = false;
  const result = await reconcile(thread, bridge, false, async () => {
    sent = true;
    return Result.ok({ state: "duplicate" as const });
  });
  expect(result).toMatchObject({ status: "error", error: { detail: "Missing message cursor" } });
  expect(sent).toBe(false);
  expect(actions).toHaveLength(0);
});

test("a failed delivery leaves acknowledgements and enrollment unchanged", async () => {
  const { thread, actions } = forumThread();
  const failure = new Transient({ operation: "publish", detail: "unavailable" });
  const result = await reconcile(thread, bridge, false, async () => Result.err(failure));
  expect(result).toEqual(Result.err(failure));
  expect(actions).toHaveLength(0);
});

test("one inaccessible project does not stop archived thread reconciliation", async () => {
  const active = forumThread();
  const archived = forumThread(DISCORD_IDS.channels.COMMIT_OVERFLOW, "old");
  const client = active.thread.client;
  Object.assign(client, {
    channels: {
      fetch: async () => ({
        type: ChannelType.GuildForum,
        guildId: DISCORD_GUILD_ID,
        threads: {
          fetchActive: async () => ({ threads: [active.thread] }),
          fetchArchived: async () => ({ threads: [archived.thread], hasMore: false }),
        },
      }),
    },
  });
  let checked = 0;
  const job = commitSchedule({
    ...bridge,
    optedOut: async () => {
      checked++;
      if (checked === 1) panic("preference unavailable");
      return true;
    },
  });
  const result = await job.run({ client, renew: async () => true });
  expect(checked).toBe(2);
  expect(result).toMatchObject({
    status: "error",
    error: { detail: "Could not reconcile 1 thread" },
  });
  expect(active.actions).toHaveLength(0);
  expect(archived.actions).toHaveLength(0);
});

test("a global opt-out prevents any publication or enrollment", async () => {
  const { thread, actions } = forumThread();
  let sent = false;
  await expectReconciled(thread, { ...bridge, optedOut: async () => true }, false, async () => {
    sent = true;
    return Result.ok({ state: "duplicate" as const });
  });
  expect(sent).toBe(false);
  expect(actions).toHaveLength(0);
});

test("loss of consent, audience or writer while reading history cancels the entire snapshot", async () => {
  for (const revocation of ["consent", "visibility", "lease"]) {
    const { thread, actions } = forumThread();
    let leaseChecks = 0;
    let checks = 0;
    let published = 0;
    await expectReconciled(
      thread,
      {
        ...bridge,
        active: async () => revocation !== "lease" || ++leaseChecks === 1,
        publishable: async () => revocation !== "visibility",
        optedOut: async () => revocation === "consent" && ++checks === 2,
      },
      false,
      async () => {
        published++;
        return Result.ok({ state: "duplicate" as const });
      },
    );
    expect(published).toBe(0);
    expect(actions).toHaveLength(0);
  }
});

test("a retired gateway cannot acknowledge a save or enroll the author after a site receipt", async () => {
  const { thread, actions } = forumThread();
  let current = true;
  await expectReconciled(thread, { ...bridge, active: async () => current }, false, async () => {
    current = false;
    return Result.ok({ state: "ok" as const, handle: "maker", accepted: ["published"] });
  });
  expect(current).toBe(false);
  expect(actions).toHaveLength(0);
});

test("a stale schedule cannot scan the project forum", async () => {
  const { thread } = forumThread();
  let scanned = false;
  Object.assign(thread.client, {
    channels: {
      fetch: async () => {
        scanned = true;
      },
    },
  });
  const outcome = await commitSchedule(bridge).run({
    client: thread.client,
    renew: async () => false,
  });
  expect(Result.isError(outcome)).toBe(true);
  expect(scanned).toBe(false);
});

test("the announcement belongs to an organizer without using up their project", async () => {
  const notice = forumThread(DISCORD_IDS.channels.COMMIT_OVERFLOW, ANNOUNCEMENT_THREAD);
  expect(await collectThread(notice.thread, bridge.optedOut)).toEqual(Result.ok(undefined));
  expect(notice.actions).toHaveLength(0);
});
test("the preview reader gets the same marked posts without Discord writes", async () => {
  const { thread, actions } = forumThread();
  const snapshot = await readSnapshot(thread);
  expect(snapshot).not.toHaveProperty("handle");
  expect(snapshot.posts.map((p) => p.message)).toEqual(["published", "tooEarly"]);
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
    if (!target) panic("Preview did not start");
    const frames: unknown[] = [];
    const publish = async (secret: string, snapshot: unknown, config?: unknown) => {
      expect(secret).toBe(preview.secret);
      expect(config).toBe(preview);
      frames.push(snapshot);
      return Result.ok({ state: "ok" as const, handle: "builder", accepted: ["published"] });
    };
    await expectReconciled(thread, target, false, publish);
    expect(frames[0]).toMatchObject({ posts: [{ message: "published" }, { message: "tooEarly" }] });
    unmark();
    await expectReconciled(thread, target, false, publish);
    expect(frames[1]).toMatchObject({ posts: [{ message: "tooEarly" }] });
    await expectReconciled(
      forumThread(DISCORD_IDS.channels.COMMIT_OVERFLOW, "other").thread,
      target,
      false,
      publish,
    );
    await expectReconciled(
      thread,
      { ...target, preview: { ...preview, owner: "other" } },
      false,
      publish,
    );
    expect(bridgeFor(bridge.secret, preview, bridge.optedOut)?.preview).toBeUndefined();
    setSystemTime(new Date(PREVIEW_END));
    expect(bridgeFor(undefined, preview, bridge.optedOut)).toBeUndefined();
    await expectReconciled(thread, target, false, publish);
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
