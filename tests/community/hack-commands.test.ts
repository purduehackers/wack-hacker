/** @fileoverview Rehearse slash command effects with Discord's own command parser and a local channel. */
import { expect, test } from "bun:test";

import { panic, Result } from "better-result";
import {
  ApplicationCommandOptionType as Option,
  AutocompleteInteraction,
  ChannelType,
  Client,
  ChatInputCommandInteraction,
  MessageFlags,
} from "discord.js";

import {
  hackNightCommand,
  ownsPhotoThread,
  renameHackNight,
} from "../../gateway/community/commands/hack-night.ts";
import { imageDropCommand } from "../../gateway/community/commands/image-drop.ts";
import { Transient } from "../../gateway/community/core/errors.ts";
import { redisClient } from "../../gateway/community/core/redis/client.ts";
import type { ImageDrop, ImageDropStore } from "../../gateway/community/integrations/image-drop.ts";
import {
  createImageDropStore,
  generateEventSlug,
  hackNightDrop,
} from "../../gateway/community/integrations/image-drop.ts";
import { fridayOfWeek } from "../../gateway/community/utils/dates.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import { fixture as loopback } from "../machines/redis.ts";
import { bot, pilot } from "../policy-fixture.ts";

const friday = fridayOfWeek(new Date());
const thread = {
  type: ChannelType.PublicThread as const,
  name: "Hack Night Images - 01/01",
  ownerId: bot,
  guildId,
  parentId: pilot.parent,
  archived: false,
  locked: false,
  createdAt: friday,
  id: pilot.thread,
};
const event = { name: "Hack Night", slug: "hack-night", published: true, id: 22 };
const failure = new Transient({ operation: "fixture", detail: "response lost" });
const runtime = { renew: async () => true };
const interactionId = "100000000000000005";

function incoming(roles: string[]) {
  return {
    entitlements: [],
    authorizing_integration_owners: { 0: guildId },
    channel: { id: pilot.parent },
    guild_id: guildId,
    application_id: bot,
    id: interactionId,
    member: { user: { id: pilot.owner, bot: false, username: "pilot" }, roles },
  };
}

function parseCommand(client: Client<true>, replies: string[]) {
  return function interaction(command: string, slug?: string, roles = [organizerRole]) {
    const options = slug ? [{ name: "event", type: Option.String, value: slug }] : [];
    const input =
      command === "image-drop"
        ? options
        : [
            {
              name: command,
              type: Option.Subcommand,
              options: [
                { name: "emoji", type: Option.String, value: "💡" },
                { name: "version", type: Option.String, value: "v7.11" },
                ...options,
              ],
            },
          ];
    const data = {
      ...incoming(roles),
      data: { name: command === "image-drop" ? command : "hack-night", type: 1, options: input },
    };
    const item = Reflect.construct(ChatInputCommandInteraction, [client, data]);
    if (!(item instanceof ChatInputCommandInteraction)) return panic("Malformed command");
    Object.assign(item, {
      deferReply: async (payload: unknown) => {
        expect(payload).toEqual({ flags: MessageFlags.Ephemeral });
      },
      editReply: async ({ content }: { content: string }) => {
        replies.push(content);
      },
    });
    return item;
  };
}

function fixture() {
  const client = new Client<true>({ intents: [] });
  Object.assign(client, { user: { id: bot } });
  const actions: string[] = [];
  const posts: unknown[] = [];
  const replies: string[] = [];
  const room = {
    id: pilot.parent,
    guildId,
    name: "🌙hack-night",
    type: ChannelType.GuildText,
    threads: { fetchActive: async () => ({ threads: new Map([[thread.id, thread]]) }) },
    async setName(name: string) {
      actions.push("rename");
      this.name = name;
      return this;
    },
    async send(payload: unknown) {
      posts.push(payload);
      return {
        id: thread.id,
        channelId: pilot.parent,
        author: { id: bot },
        startThread: async () => thread,
      };
    },
  };
  Object.assign(client.channels, { fetch: async () => room });
  const target = {
    channelId: pilot.parent,
    pingRoleId: undefined,
    archive: true,
    restricted: false,
    sync: false,
    rsvpEventIds: [],
    ...runtime,
    canArchive: async () => true,
  };
  const dashboard = {
    pilot: true,
    async setVersion(version: string) {
      actions.push(version);
      return Result.ok(undefined);
    },
  };
  let current: ImageDrop = hackNightDrop(friday);
  const drops: ImageDropStore = {
    get: async () => Result.ok(current),
    set: async (_, value) => {
      actions.push("store");
      current = value;
      return Result.ok(undefined);
    },
  };
  const cms = {
    findEventBySlug: async () => Result.ok(event),
    listImages: async () => Result.ok([]),
    attachImages: async () => Result.ok(0),
  };
  const deps = { drops, target, dashboard, cms, directory: { suggest: async () => [] } };
  return {
    actions,
    posts,
    replies,
    deps,
    room,
    client,
    interaction: parseCommand(client, replies),
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("event commands finish the gateway's private reply without acknowledging twice", async () => {
  await using box = fixture();
  const acknowledged = {
    deferred: true,
    ephemeral: true,
    deferReply: async () => panic("Duplicate acknowledgement"),
  };
  const start = box.interaction("start");
  const drop = box.interaction("image-drop", event.slug);
  Object.assign(start, acknowledged);
  Object.assign(drop, acknowledged);
  await hackNightCommand(box.deps).execute(start, runtime);
  await imageDropCommand(box.deps).execute(drop, runtime);
  expect(box.replies).toHaveLength(2);
});

test("a dashboard failure after rename reconciles on retry with no second rename", async () => {
  await using box = fixture();
  let available = false;
  const command = hackNightCommand({
    ...box.deps,
    dashboard: {
      setVersion: async (version: string) =>
        available ? box.deps.dashboard.setVersion(version) : Result.err(failure),
    },
  });
  await command.execute(box.interaction("start"), runtime);
  expect(box.replies[0]).toContain("couldn't verify");
  available = true;
  await command.execute(box.interaction("start"), runtime);
  expect(box.actions).toEqual(["rename", "7.11"]);
  await command.execute(box.interaction("reset"), runtime);
  expect(box.room.name).toBe("🌙hack-night");
});

test("a private rehearsal changes only the isolated dashboard", async () => {
  await using box = fixture();
  const { target, dashboard, drops, directory } = box.deps;
  const command = hackNightCommand({
    target: { ...target, restricted: true, archive: false },
    dashboard,
    drops,
    directory,
  });
  await command.execute(box.interaction("start", event.slug), runtime);
  expect(box.actions).toEqual([]);
  await command.execute(box.interaction("start"), runtime);
  expect(box.actions).toEqual(["7.11"]);
  expect(box.replies.at(-1)).toContain("pilot dashboard");
  expect(box.replies.at(-1)).toContain("unchanged");
});

test("a private or mismatched thread cannot supply another Hack Night batch", () => {
  const owned = (candidate: Parameters<typeof ownsPhotoThread>[0]) =>
    ownsPhotoThread(candidate, pilot.parent, bot, generateEventSlug(friday));
  expect(owned(thread)).toBe(true);
  for (const invalid of [
    { ownerId: pilot.owner },
    { parentId: pilot.thread },
    { guildId: pilot.owner },
    { archived: true },
    { locked: true },
    { createdAt: new Date(0) },
    { name: "other" },
    { type: ChannelType.PrivateThread as const },
  ])
    expect(owned({ ...thread, ...invalid })).toBe(false);
});

test("an expired lease and an unrelated room cannot change the destination", async () => {
  await using box = fixture();
  for (const target of [
    { ...box.deps.target, renew: async () => false },
    { ...box.deps.target, channelId: pilot.thread },
  ])
    expect((await renameHackNight(box.client, target, "⚡")).status).toBe("error");
  expect(box.actions).toEqual([]);
});

test("a published event and matching Friday batch precede the first effect", async () => {
  await using box = fixture();
  const command = hackNightCommand(box.deps);
  await command.execute(box.interaction("start", "different"), runtime);
  await command.execute(box.interaction("start", event.slug, []), runtime);
  expect(box.actions).toEqual([]);
  await command.execute(box.interaction("start", event.slug), runtime);
  expect(box.actions).toEqual(["rename", "7.11", "store"]);
  expect(await box.deps.drops.get(thread.id)).toMatchObject({
    value: { batchId: generateEventSlug(friday), event },
  });
});

test("provider retries see a lost organizer role before sending a request", async () => {
  await using box = fixture();
  let active = true;
  const checks: boolean[] = [];
  const command = hackNightCommand({
    ...box.deps,
    dashboard: {
      async setVersion(_version, confirm) {
        checks.push(!!confirm && (await confirm()));
        return Result.ok(undefined);
      },
    },
    cms: {
      ...box.deps.cms,
      listImages: async () =>
        Result.ok([
          {
            id: 1,
            filename: "test.jpg",
            url: "https://example.org/test.jpg",
            discordMessageId: pilot.thread,
            discordUserId: pilot.owner,
            uploadedAt: friday.toISOString(),
          },
        ]),
      async attachImages(_event, _images, confirm) {
        active = false;
        checks.push(!!confirm && (await confirm()));
        return Result.err(failure);
      },
    },
  });
  await command.execute(box.interaction("start", event.slug), { renew: async () => active });
  expect(checks).toEqual([true, false]);
  expect(box.replies).toEqual([]);
});

test("only a public photo destination receives an image drop, with the interaction nonce", async () => {
  await using box = fixture();
  const command = imageDropCommand(box.deps);
  box.deps.target.archive = false;
  await command.execute(box.interaction("image-drop", event.slug), runtime);
  box.deps.target.archive = true;
  await command.execute(box.interaction("image-drop", event.slug, []), runtime);
  const rejected = imageDropCommand({
    ...box.deps,
    cms: { findEventBySlug: async () => Result.ok({ ...event, published: false }) },
  });
  await rejected.execute(box.interaction("image-drop", event.slug), runtime);
  expect(box.posts).toEqual([]);
  await command.execute(box.interaction("image-drop", event.slug), runtime);
  expect(box.posts).toMatchObject([
    { allowedMentions: { parse: [] }, nonce: interactionId, enforceNonce: true },
  ]);
  expect(box.actions).toEqual(["store"]);
});

test("a private image drop invites only its organizer and never links a gallery", async () => {
  await using box = fixture();
  const { drops, directory, target } = box.deps;
  const command = imageDropCommand({
    target: { ...target, restricted: true, archive: false },
    drops,
    directory,
  });
  const requests: unknown[] = [];
  Object.assign(box.room.threads, {
    create: async (options: unknown) => {
      requests.push(options);
      return {
        ...thread,
        type: ChannelType.PrivateThread,
        members: { add: async (id: string) => box.actions.push(id) },
      };
    },
  });
  const elsewhere = box.interaction("image-drop", event.slug);
  Object.assign(elsewhere, { channelId: pilot.thread });
  await command.execute(elsewhere, runtime);
  await command.execute(box.interaction("image-drop", event.slug, []), runtime);
  expect(requests).toEqual([]);
  await command.execute(box.interaction("image-drop", event.slug), runtime);
  expect(requests).toMatchObject([{ type: ChannelType.PrivateThread, invitable: false }]);
  expect(box.actions).toEqual([pilot.owner]);
  expect(box.posts).toEqual([]);
  expect(box.replies.at(-1)).toContain("Photos stay in Discord");
});

test("event suggestions exclude drafts and recheck authorization after lookup", async () => {
  await using box = fixture();
  const suggestions: unknown[] = [];
  for (const roles of [[], [organizerRole]]) {
    const payload = {
      ...incoming(roles),
      data: {
        type: 1,
        name: "image-drop",
        options: [{ name: "event", type: Option.String, value: "hack", focused: true }],
      },
    };
    const item = Reflect.construct(AutocompleteInteraction, [box.client, payload]);
    if (!(item instanceof AutocompleteInteraction)) return panic("Malformed interaction");
    Object.assign(item, { respond: async (options: unknown) => suggestions.push(options) });
    let valid = true;
    const command = imageDropCommand({
      ...box.deps,
      directory: {
        suggest: async () => {
          valid = false;
          return [event, { ...event, slug: "secret", published: false }];
        },
      },
    });
    await command.autocomplete(item, { renew: async () => valid });
    if (roles.length) await command.autocomplete(item, runtime);
  }
  expect(suggestions).toEqual([[], [{ name: event.name, value: event.slug }]]);
});

test.skipIf(!process.env.REDIS_TEST_URL)(
  "one concurrent gallery link wins and neither delayed writes nor expiry can redirect it",
  async () => {
    await using local = loopback();
    const id = local.namespace;
    const batch = hackNightDrop(friday);
    const store = createImageDropStore(redisClient(local.redis));
    const first = { ...batch, event };
    const second = { ...batch, event: { ...event, id: 24, slug: "other" } };
    expect((await store.set(id, first)).status).toBe("error");
    expect((await store.set(id, batch)).status).toBe("ok");
    const results = await Promise.all([store.set(id, first), store.set(id, second)]);
    expect(results.map((receipt) => receipt.status).sort()).toEqual(["error", "ok"]);
    const winner = Result.isOk(results[0]) ? first : second;
    expect((await store.set(id, winner)).status).toBe("ok");
    expect((await store.set(id, batch)).status).toBe("error");
    expect(await store.get(id)).toMatchObject({ value: winner });
    await local.redis.del("image-drop:" + id);
    expect((await store.set(id, winner)).status).toBe("error");
    await local.redis.set("hack-night-thread:" + id, batch.batchId);
    expect((await store.set(id, winner)).status).toBe("ok");
    await local.redis.del("image-drop:" + id, "hack-night-thread:" + id);
  },
);
