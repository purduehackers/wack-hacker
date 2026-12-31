/** @fileoverview Exercise command dispatch and authorization under replay and revocation. */

import { expect, test } from "bun:test";

import { DISCORD_IDS } from "@wack/discord/index.ts";
import { stagingDenied } from "@wack/discord/staging.ts";
import { Transient } from "@wack/io/errors.ts";
import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, MessageFlags, SlashCommandBuilder } from "discord.js";

import { Ledger } from "../coordination.ts";
import { dispatch, dispatchBadge } from "../framework/dispatch.ts";
import { settings, type Settings } from "../settings.ts";
import { pilot } from "./fixture.ts";
import { config, fixture } from "./interaction.ts";

const { owner, parent } = pilot;
const peer = "100000000000000009";
const admin = DISCORD_IDS.roles.ADMIN;
const open: Settings = { ...config, ORGANIZER_CHANNEL_IDS: [] };

test("Devver rejects unlisted admins privately and admits listed callers", async () => {
  await using box = fixture();
  const env = {
    ...config,
    DISCORD_CHANNEL_IDS: parent,
    ORGANIZER_CHANNEL_IDS: parent,
    VERCEL_TARGET_ENV: "staging",
    STAGING_WHITELIST: peer,
  };
  const denied = settings.safeParse(env).data ?? panic("Invalid staging settings");
  const input = box.entry("ping");
  await box.run(input, denied);
  await box.run(input, denied);
  const button = box.entry("badge", { source: "button" });
  if (!button.isButton()) return panic("Expected a badge button");
  await dispatchBadge(button, denied, box.ledger, async () => {
    box.calls.push("opened");
  });
  const refusal = { content: stagingDenied, flags: MessageFlags.Ephemeral };
  expect(box.replies).toEqual([refusal, refusal]);
  expect(box.calls).toEqual([]);
  const listed =
    settings.safeParse({ ...env, STAGING_WHITELIST: peer + ", " + owner }).data ??
    panic("Invalid list");
  await box.run(box.entry("ping"), listed);
  expect(box.calls).toEqual(["ping"]);
});

test("public commands each run once, even on duplicate interactions", async () => {
  await using box = fixture();
  for (const name of ["ping", "commit-overflow"]) {
    const input = box.entry(name, { parentId: parent });
    await Promise.all([box.run(input, open), box.run(input, open)]);
  }
  expect(box.calls).toEqual(["ping", "commit-overflow"]);
  expect(box.acknowledgements).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("the Discord bot ignores expired, unrelated and out-of-scope interactions", async () => {
  await using box = fixture();
  await box.run(box.entry("wack", { source: "button" }));
  await box.run(box.entry("badge", { source: "button", author: peer }));
  await box.run(box.entry("ping", { parentId: peer }));
  await box.run(box.entry("ping", { age: 3100 }));
  await box.run(box.entry("ping"), { ...config, DISCORD_BOT_CLIENT_ID: peer });
  box.state.active = false;
  await box.run(box.entry("phack"));
  expect(box.claims.size).toBe(0);
  expect(box.acknowledgements).toEqual([]);
  expect(box.calls).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("organizer operations require current role and writer", async () => {
  await using box = fixture();
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  await box.run(box.entry("phack", { parentId: parent }));
  box.roles.length = 0;
  await box.run(box.entry("image-drop"));
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  expect(box.calls).toEqual(["phack"]);
  expect(box.replies).toHaveLength(1);
  expect(box.replies[0]).toMatchObject({ content: expect.stringContaining("permission") });
});

test("organizer commands acknowledge once after claim, before slow permission reads", async () => {
  await using box = fixture();
  const commands = ["phack", "hack-night", "image-drop", "commit-overflow"];
  box.roles.push(admin);
  const beforeRead: number[] = [];
  for (const name of commands) {
    const input = box.entry(name, { target: peer });
    await dispatch(input, box.registry, config, box.ledger, async (path) => {
      if (path === "/users/@me") {
        beforeRead.push(box.acknowledgements.length);
        Object.defineProperty(input, "createdTimestamp", { value: Date.now() - 4000 });
      }
      return box.read(path);
    });
  }
  expect(beforeRead).toEqual([1, 2, 3, 4]);
  expect(box.acknowledgements).toEqual(
    commands.map(() => ({ claimed: true, payload: { flags: MessageFlags.Ephemeral } })),
  );
  expect(box.calls).toEqual(commands);
});

test("failed acknowledgements and loss of the lease during authorization stop execution", async () => {
  await using box = fixture();
  const lost = box.entry("phack");
  Object.assign(lost, { deferReply: async () => panic("missing acknowledgement") });
  await box.run(lost);
  await box.run(lost);
  await dispatch(box.entry("image-drop"), box.registry, config, box.ledger, async (path) => {
    box.state.active = false;
    return box.read(path);
  });
  expect(box.claims.size).toBe(2);
  expect(box.acknowledgements).toHaveLength(1);
  expect(box.calls).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("a stale admin role cannot select another builder's project", async () => {
  await using box = fixture();
  await box.run(box.entry("commit-overflow", { target: owner }), open);
  await box.run(box.entry("commit-overflow", { target: peer }));
  box.roles.push(admin);
  await box.run(box.entry("commit-overflow", { target: peer }), open);
  await box.run(box.entry("commit-overflow", { target: peer }));
  expect(box.replies).toHaveLength(1);
  expect(box.calls).toEqual(["commit-overflow", "commit-overflow", "commit-overflow"]);
});

function publicCards() {
  const box = fixture();
  box.state.private = false;
  box.roles.splice(0, box.roles.length, admin);
  const read = async (path: string) => {
    const value = await box.read(path);
    return path === "/channels/" + parent && "permission_overwrites" in value
      ? { ...value, type: ChannelType.GuildForum }
      : value;
  };
  return {
    ...box,
    forum: () =>
      dispatch(
        box.entry("commit-overflow", { target: peer, parentId: parent }),
        box.registry,
        open,
        box.ledger,
        read,
      ),
  };
}

test("an admin can view a builder in public text and public forum threads without organizer access", async () => {
  await using box = publicCards();
  await box.run(box.entry("commit-overflow", { target: peer }), open);
  await box.forum();
  box.roles.length = 0;
  await box.forum();
  expect(box.calls).toEqual(["commit-overflow", "commit-overflow"]);
  expect(box.replies).toHaveLength(1);
  expect(box.acknowledgements).toHaveLength(3);
});

test("a role revoked mid-command prevents a delayed write, and failure notices contain no secrets", async () => {
  await using box = fixture();
  box.registry.unshift({
    builder: new SlashCommandBuilder().setName("phack"),
    async execute(input, runtime) {
      box.roles.length = 0;
      if (await runtime?.renew()) box.calls.push("write");
      expect(input.deferred).toBe(true);
      return Result.err(new Transient({ operation: "write", detail: "private data" }));
    },
  });
  await box.run(box.entry("phack"));
  expect(box.calls).toEqual([]);
  expect(box.replies).toHaveLength(1);
  expect(box.replies[0]).toMatchObject({ content: expect.stringContaining("confirm") });
  expect(JSON.stringify(box.replies)).not.toContain("private data");
});

const redisUrl = process.env.REDIS_TEST_URL;
test.skipIf(!redisUrl)(
  "the next writer cannot repeat a command after losing its acknowledgement",
  async () => {
    const target = redisUrl && URL.parse(redisUrl);
    if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
      return panic("Use a disposable loopback REDIS_TEST_URL");
    await using box = fixture();
    await using cleanup = new AsyncDisposableStack();
    const redis = new RedisClient(target.href);
    const namespace = crypto.randomUUID();
    const first = new Ledger(redis, namespace);
    const next = new Ledger(redis, namespace);
    const input = box.entry("phack");
    cleanup.defer(async () => {
      await first.release();
      await next.release();
      await redis.del("{" + namespace + "}:pending:done:state:command:" + input.id);
      redis.close();
    });
    expect(await first.acquire()).toBe(true);
    await dispatch(input, box.registry, config, first, box.read);
    await first.release();
    expect(await next.acquire()).toBe(true);
    await dispatch(input, box.registry, config, next, box.read);
    await dispatch(box.entry("phack"), box.registry, config, first, box.read);
    expect(await next.read("command:" + input.id)).toBe("claimed");
    expect(box.calls).toEqual(["phack"]);
  },
);
