/** @fileoverview Exercise command dispatch and authorization under replay and revocation. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import { RedisClient } from "bun";
import { ChannelType, MessageFlags, SlashCommandBuilder } from "discord.js";

import { Ledger } from "../../community/coordination.ts";
import { dispatch } from "../../community/framework/dispatch.ts";
import type { Settings } from "../../community/settings.ts";
import { DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import { pilot } from "./fixture.ts";
import { config, fixture } from "./interaction.ts";

const { owner, parent } = pilot;
const peer = "100000000000000009";
const admin = DISCORD_IDS.roles.ADMIN;
const open: Settings = { ...config, ORGANIZER_CHANNEL_IDS: [], COMMUNITY_PERMISSIONS: {} };

test("public commands and badge controls each run once, even on duplicate interactions", async () => {
  await using box = fixture();
  for (const name of ["ping", "privacy", "badge", "commit-overflow"]) {
    const input = box.entry(name, { parentId: parent });
    await Promise.all([box.run(input, open), box.run(input, open)]);
  }
  const click = box.entry("badge", { source: "button", parentId: parent });
  await box.run(click, open);
  await box.run(click, open);
  expect(box.calls).toEqual(["ping", "privacy", "badge", "commit-overflow", "badge button"]);
  expect(box.acknowledgements).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("the community bot ignores expired, unrelated and out-of-scope interactions", async () => {
  await using box = fixture();
  await box.run(box.entry("wack", { source: "button" }));
  await box.run(box.entry("badge", { source: "button", author: peer }));
  await box.run(box.entry("ping", { parentId: peer }));
  await box.run(box.entry("ping", { age: 3100 }));
  await box.run(box.entry("ping"), { ...config, DISCORD_BOT_CLIENT_ID: peer });
  for (const mode of ["off", "shadow"] as const)
    await box.run(box.entry("ping"), { ...config, COMMUNITY_CHANNEL_MODES: { [parent]: mode } });
  box.state.active = false;
  await box.run(box.entry("phack"));
  expect(box.claims.size).toBe(0);
  expect(box.acknowledgements).toEqual([]);
  expect(box.calls).toEqual([]);
  expect(box.replies).toEqual([]);
});

test("organizer operations require current role, destination, grant and writer", async () => {
  await using box = fixture();
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  await box.run(box.entry("phack", { parentId: parent }));
  await box.run(box.entry("phack"), open);
  await box.run(box.entry("phack"), { ...config, COMMUNITY_PERMISSIONS: {} });
  box.state.private = false;
  await box.run(box.entry("hack-night"));
  box.state.private = true;
  box.roles.length = 0;
  await box.run(box.entry("image-drop"));
  await box.run(box.entry("image-drop", { source: "autocomplete" }));
  expect(box.calls).toEqual(["image-drop autocomplete", "phack"]);
  expect(box.replies).toHaveLength(5);
  expect(box.replies.at(-1)).toEqual([]);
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
  expect(box.replies).toHaveLength(2);
  expect(box.calls).toEqual(["commit-overflow", "commit-overflow"]);
});

function publicCards() {
  const box = fixture();
  process.env.COMMUNITY_ORGANIZER_CHANNEL_IDS = "";
  process.env.COMMUNITY_PERMISSIONS = "{}";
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
  await box.run(box.entry("phack"), open);
  box.roles.length = 0;
  await box.forum();
  expect(box.calls).toEqual(["commit-overflow", "commit-overflow"]);
  expect(box.replies).toHaveLength(2);
  expect(box.acknowledgements).toHaveLength(4);
});

test("admin card reads require current public visibility, policy and role at delivery", async () => {
  await using box = publicCards();
  const checks: boolean[] = [];
  box.registry.unshift({
    builder: new SlashCommandBuilder().setName("commit-overflow"),
    async execute(_input, runtime) {
      if (!runtime) return panic("Missing command runtime");
      checks.push(await runtime.renew());
      box.state.private = true;
      checks.push(await runtime.renew());
      box.state.private = false;
      process.env.COMMUNITY_PERMISSIONS = JSON.stringify({ [parent]: ["public.create"] });
      checks.push(await runtime.renew());
      process.env.COMMUNITY_PERMISSIONS = "{}";
      box.roles.length = 0;
      checks.push(await runtime.renew());
      box.roles.push(admin);
      box.state.active = false;
      checks.push(await runtime.renew());
      return Result.ok();
    },
  });
  await box.forum();
  expect(checks).toEqual([true, false, false, false, false]);
});

test("removing a write capability while the command is running prevents dispatch", async () => {
  await using box = fixture();
  box.registry.unshift({
    builder: new SlashCommandBuilder().setName("phack"),
    async execute(_input, runtime) {
      expect(await runtime?.renew()).toBe(true);
      process.env.COMMUNITY_PERMISSIONS = "{}";
      expect(await runtime?.renew()).toBe(false);
      box.calls.push("checked");
      return Result.ok();
    },
  });
  await box.run(box.entry("phack"));
  expect(box.calls).toEqual(["checked"]);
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
