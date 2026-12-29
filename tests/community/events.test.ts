/** @fileoverview Exercise the real event router without a Discord socket, tokens or outbound messages. */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import { Result } from "better-result";
import {
  ChannelType,
  Client,
  Events,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  PermissionFlagsBits,
} from "discord.js";

import {
  attachEventRouter,
  defineEvent,
  permitted,
  type AnyEventHandler,
} from "../../gateway/community/framework/events.ts";
import type { Settings } from "../../gateway/settings.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import { bot, pilot } from "../policy-fixture.ts";

const member = { id: pilot.owner, bot: false };
const parent = { id: pilot.parent, guildId, type: ChannelType.GuildText };
const thread = { id: pilot.thread, parentId: parent.id, guildId, type: ChannelType.PublicThread };
const other = "100000000000000009";
const post = {
  id: "100000000000000005",
  guildId,
  channel: parent,
  channelId: parent.id,
  author: member,
  content: "hello",
  mentions: { users: new Set<string>() },
};
const roomPost = { ...post, channel: thread, channelId: thread.id };

function fixture() {
  const client = new Client<true>({ intents: [] });
  const bus = new EventEmitter();
  const live = { id: bot, public: true, extra: false, claimed: true, unavailable: false };
  const config: Settings = {
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_BOT_TOKEN: "placeholder",
    DISCORD_CHANNEL_IDS: [parent.id],
    ORGANIZER_CHANNEL_IDS: [],
    AGENT_URL: "http://127.0.0.1:3000",
    AGENT_INGRESS_SECRET: "test".repeat(8),
    REDIS_URL: "redis://127.0.0.1",
  };
  Object.assign(client, { user: live, on: bus.on.bind(bus) });
  const view = PermissionFlagsBits.ViewChannel;
  const fetches: string[] = [];
  Object.assign(client.channels, {
    fetch: async (id: string) => {
      fetches.push(id);
      if (live.unavailable) return { ...parent, guildId: other };
      return {
        ...parent,
        guild: { roles: { everyone: {}, fetch: async () => [] } },
        permissionsFor: () => ({ has: () => live.public }),
        permissionOverwrites: {
          cache: [
            { id: guildId, type: 0, deny: { bitfield: view }, allow: { bitfield: 0n } },
            {
              id: live.extra ? other : organizerRole,
              type: 0,
              deny: { bitfield: 0n },
              allow: { bitfield: view },
            },
          ],
        },
      };
    },
  });
  const pending: Promise<void>[] = [];
  const tasks = {
    draining: false,
    track(work: () => Promise<void>) {
      const dispatched = work();
      pending.push(dispatched);
      return dispatched;
    },
  };
  const claims = new Set<string>();
  const captured: string[] = [];
  function start(handlers: AnyEventHandler[]) {
    attachEventRouter(client, {
      handlers,
      config,
      tasks,
      ledger: { renew: async () => live.claimed },
      dedup: {
        claim: async (key: string) => {
          if (claims.has(key)) return false;
          claims.add(key);
          return true;
        },
      },
      reporter: {
        emit: (event) => captured.push(event.status),
        captureDefect: () => captured.push("caught"),
      },
    });
  }
  async function emit(name: Events, ...args: unknown[]) {
    bus.emit(name, ...args);
    await Promise.all(pending.splice(0));
  }
  return {
    live,
    tasks,
    client,
    config,
    claims,
    start,
    emit,
    fetches,
    captured,
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("a public thread inherits only its approved live parent and mentions stay marked for Eve", async () => {
  await using box = fixture();
  const addressedEvents: boolean[] = [];
  box.start([
    defineEvent({
      kind: "message",
      name: "chat",
      matches: (message) => message.content !== "other",
      dedupKey: (message) => message.id,
      handle: async (_, scope) => {
        addressedEvents.push(scope.isBotMention);
        return Result.ok();
      },
    }),
  ]);
  for (const item of [
    { ...post, guildId: other },
    { ...post, author: { ...member, bot: true } },
    { ...post, webhookId: other },
    { ...post, channel: { ...parent, id: other } },
    { ...roomPost, channel: { ...thread, parentId: other } },
    { ...roomPost, channel: { ...thread, type: ChannelType.PrivateThread } },
    { ...roomPost, channel: { ...thread, guildId: other } },
  ])
    await box.emit(Events.MessageCreate, item);
  box.config.WACK_CONVERSATION = { [parent.id]: "shadow" };
  await box.emit(Events.MessageCreate, post);
  box.config.WACK_CONVERSATION = { [parent.id]: "live" };
  box.live.id = other;
  await box.emit(Events.MessageCreate, post);
  box.live.id = bot;
  expect(box.fetches).toEqual([]);
  await box.emit(Events.MessageCreate, { ...post, content: "other" });
  expect(box.claims.size).toBe(0);
  await box.emit(Events.MessageCreate, post);
  await box.emit(Events.MessageCreate, post);
  await box.emit(Events.MessageCreate, {
    ...roomPost,
    id: other,
    content: "  <@" + bot + "> hi",
    mentions: { users: new Set([bot]) },
  });
  await box.emit(Events.MessageCreate, {
    ...post,
    id: "100000000000000006",
    mentions: { ...post.mentions, repliedUser: { id: bot } },
  });
  expect(addressedEvents).toEqual([false, true, true]);
  expect(box.claims.size).toBe(3);
});

test("a stale writer, a draining daemon and unverified room visibility prevent handler execution", async () => {
  await using box = fixture();
  const fired: string[] = [];
  box.start([
    defineEvent({
      name: "watch",
      kind: "messageDelete",
      handle: async (message, ctx) => {
        if (await ctx.renew()) fired.push(message.id);
        return Result.ok();
      },
    }),
  ]);
  box.live.claimed = false;
  await box.emit(Events.MessageDelete, roomPost);
  box.live.claimed = true;
  box.tasks.draining = true;
  await box.emit(Events.MessageDelete, roomPost);
  box.tasks.draining = false;
  box.live.unavailable = true;
  await box.emit(Events.MessageDelete, roomPost);
  box.live.unavailable = false;
  box.live.public = false;
  await box.emit(Events.MessageDelete, roomPost);
  expect(fired).toEqual([]);
  box.config.ORGANIZER_CHANNEL_IDS = [parent.id];
  await box.emit(Events.MessageDelete, roomPost);
  expect(fired).toEqual([roomPost.id]);
  box.live.extra = true;
  expect(await permitted(box.client, parent.id, box.config)).toBe(false);
  box.live.public = true;
  expect(await permitted(box.client, parent.id, box.config)).toBe(false);
});

test("partial edits must still match the authenticated message and scope", async () => {
  await using box = fixture();
  const fired: number[] = [];
  box.start([
    defineEvent({
      name: "edited",
      kind: "messageUpdate",
      handle: async ({ receivedAt }) => {
        fired.push(receivedAt);
        return Result.ok();
      },
    }),
  ]);
  for (const next of [
    { ...roomPost, id: other },
    { ...roomPost, channelId: other },
    { ...roomPost, author: { ...member, bot: true } },
    { ...roomPost, webhookId: other },
    roomPost,
    roomPost,
  ])
    await box.emit(Events.MessageUpdate, roomPost, {
      ...roomPost,
      partial: true,
      fetch: async () => next,
    });
  expect(fired).toHaveLength(2);
  expect(new Set(fired).size).toBe(2);
});

test("only our own green marks can reach the delegated Commit Overflow bridge", async () => {
  await using box = fixture();
  const fired: string[] = [];
  const events = ["commit-overflow.mark", "image-drop", "unrelated"].map((name) =>
    defineEvent({
      name,
      kind: "reactionAdd",
      handle: async () => {
        fired.push(name);
        return Result.ok();
      },
    }),
  );
  box.start([
    ...events,
    defineEvent({
      name: "commit-overflow.unmark",
      kind: "reactionRemove",
      handle: async () => {
        fired.push("unmark");
        return Result.ok();
      },
    }),
  ]);
  const self = { id: bot, bot: true };
  const green = { message: roomPost, emoji: { name: "🟩" } };
  await box.emit(Events.MessageReactionAdd, green, { ...self, id: other });
  await box.emit(Events.MessageReactionAdd, { message: roomPost, emoji: { name: "⛔" } }, self);
  await box.emit(
    Events.MessageReactionAdd,
    { message: roomPost, emoji: { id: other, name: "🟩" } },
    self,
  );
  await box.emit(Events.MessageReactionAdd, green, self);
  await box.emit(
    Events.MessageReactionRemove,
    { message: roomPost, emoji: { id: "1054579874616066068" } },
    self,
  );
  expect(fired).toEqual(["commit-overflow.mark", "unmark"]);
  await box.emit(Events.MessageReactionAdd, green, member);
  expect(fired.slice(2)).toEqual(["commit-overflow.mark", "image-drop", "unrelated"]);
});

test("a subscriber needs an enrolled public guild event and one dispatch per identity", async () => {
  await using box = fixture();
  const prior = new Map(
    ["WACK_RSVP_EVENT_IDS", "WACK_HACK_NIGHT_GUILD_SYNC"].map((key) => [key, process.env[key]]),
  );
  using restore = new DisposableStack();
  restore.defer(() => {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.WACK_HACK_NIGHT_GUILD_SYNC;
  delete process.env.WACK_RSVP_EVENT_IDS;
  const fired: string[] = [];
  box.start([
    defineEvent({
      name: "rsvp",
      kind: "scheduledEventUserAdd",
      dedupKey: ({ event, user }) => event.id + ":" + user.id,
      handle: async ({ event }) => {
        fired.push(event.id);
        return Result.ok();
      },
    }),
  ]);
  const session = {
    id: other,
    guildId,
    entityType: GuildScheduledEventEntityType.External,
    privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
  };
  const add = Events.GuildScheduledEventUserAdd;
  await box.emit(add, session, member);
  process.env.WACK_RSVP_EVENT_IDS = other + ",invalid";
  await box.emit(add, session, member);
  process.env.WACK_RSVP_EVENT_IDS = other;
  await box.emit(add, { ...session, guildId: other }, member);
  await box.emit(add, { ...session, id: post.id }, member);
  await box.emit(add, { ...session, channelId: other }, member);
  await box.emit(
    add,
    { ...session, entityType: GuildScheduledEventEntityType.StageInstance },
    member,
  );
  await box.emit(add, session, { ...member, bot: true });
  expect(fired).toEqual([]);
  await box.emit(add, session, member);
  await box.emit(add, session, member);
  process.env.WACK_HACK_NIGHT_GUILD_SYNC = "1";
  await box.emit(add, { ...session, id: post.id }, member);
  expect(fired).toEqual([other, post.id]);
});

test("new and deleted forum posts reach independent handlers only in an approved parent", async () => {
  await using box = fixture();
  const fired: string[] = [];
  box.start([
    defineEvent({
      name: "enroll",
      kind: "threadCreate",
      dedupKey: (value) => value.id,
      handle: async (value) => {
        fired.push("created " + value.id);
        return Result.ok();
      },
    }),
    defineEvent({
      name: "withdraw",
      kind: "threadDelete",
      handle: async (value) => {
        fired.push("deleted " + value.id);
        return Result.ok();
      },
    }),
  ]);
  await box.emit(Events.ThreadCreate, thread, false);
  await box.emit(Events.ThreadCreate, { ...thread, parentId: other }, true);
  await box.emit(Events.ThreadCreate, thread, true);
  await box.emit(Events.ThreadCreate, thread, true);
  await box.emit(Events.ThreadDelete, { ...thread, type: ChannelType.PrivateThread });
  await box.emit(Events.ThreadDelete, thread);
  expect(fired).toEqual(["created " + thread.id, "deleted " + thread.id]);
  expect(box.captured).toEqual(["ok", "ok"]);
});
