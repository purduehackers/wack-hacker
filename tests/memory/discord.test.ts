/** @fileoverview Exercise the gateway and Eve source checks without Discord credentials or a network. */
import { expect, test } from "bun:test";

import { panic } from "better-result";
import {
  ChannelType,
  Client,
  MessageReferenceType,
  MessageType,
  PermissionFlagsBits,
} from "discord.js";

import {
  restSourceCheck,
  scheduledSourceCheck,
  sourceCheck,
} from "../../agent/lib/memory/discord.ts";
import { guildId, organizerRole } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";
import { configure } from "./fixture.ts";

const bot = "100000000000000001";
const parent = "100000000000000002";
const thread = "100000000000000003";
const requester = "100000000000000004";
const author = "100000000000000005";
const subject = { parent, thread, owner: requester, source: "100000000000000006", organizer: true };
const item = { channel: thread, owner: author, source: "100000000000000007" };
const prior = { ...item, channel: parent, source: "100000000000000008" };
const view = String(PermissionFlagsBits.ViewChannel);
const history = String(PermissionFlagsBits.ReadMessageHistory);
const guild = "/guilds/" + guildId;

function messagePath(ref: typeof item) {
  return "/channels/" + ref.channel + "/messages/" + ref.source;
}

function policy() {
  const overwrites = [
    { id: guildId, type: 0, allow: "0", deny: view },
    { id: organizerRole, type: 0, allow: view, deny: "0" },
    { id: bot, type: 1, allow: view, deny: "0" },
  ];
  const membership = { user: { id: requester }, roles: [organizerRole] };
  const user = { id: bot, bot: true };
  const roles = [
    { id: guildId, permissions: history },
    { id: organizerRole, permissions: "0" },
  ];
  const room = {
    id: parent,
    guild_id: guildId,
    type: ChannelType.GuildText,
    permission_overwrites: overwrites,
  };
  const child = {
    id: thread,
    guild_id: guildId,
    type: ChannelType.PublicThread,
    parent_id: parent,
  };
  const responses = new Map<string, unknown>([
    ["/users/@me", user],
    [guild + "/members/" + requester, membership],
    [guild + "/members/" + bot, { user, roles: [] }],
    [guild + "/roles", roles],
    ["/channels/" + parent, room],
    ["/channels/" + thread, child],
  ]);
  return { overwrites, membership, responses, child };
}

function fixture() {
  configure(parent);
  const previous = process.env.DISCORD_BOT_CLIENT_ID;
  process.env.DISCORD_BOT_CLIENT_ID = bot;
  const client = new Client<true>({ intents: [] });
  const auth = policy();
  const calls: string[] = [];
  const denied = new Set<string>();
  const messages = new Map<string, unknown>();
  const read = async (path: string) => {
    calls.push(path);
    return auth.responses.get(path);
  };
  const channel = (id: string) => ({
    id,
    guildId,
    type: id === parent ? ChannelType.GuildText : ChannelType.PublicThread,
    parentId: parent,
    guild: {
      members: {
        fetch: async ({ user, force }: { user: string; force: boolean }) => ({
          id: force ? user : "stale",
        }),
      },
    },
    permissionsFor: (member: { id: string }) => ({
      has: (flags: bigint[]) =>
        flags.includes(PermissionFlagsBits.ViewChannel) &&
        flags.includes(PermissionFlagsBits.ReadMessageHistory) &&
        !denied.has(member.id),
    }),
    messages: {
      fetch: async (req: { message: string; force: boolean; cache: boolean }) => {
        if (!req.force || req.cache) return panic("Cached evidence");
        const path = messagePath({ ...item, channel: id, source: req.message });
        calls.push(path);
        return messages.get(path) ?? panic("Deleted message");
      },
    },
  });
  const child = channel(thread);
  Object.assign(client, { user: { id: bot } });
  Object.assign(client.channels, {
    fetch: async (id: string, options: { force: boolean }) =>
      options.force && id === parent ? channel(parent) : child,
  });
  function add(ref: typeof item, rest = {}, native = rest) {
    const common = {
      id: ref.source,
      type: MessageType.Default,
      author: { id: ref.owner, bot: false },
      content: "We decided to meet on Friday.",
    };
    auth.responses.set(messagePath(ref), {
      ...common,
      guild_id: guildId,
      channel_id: ref.channel,
      edited_timestamp: wireNull,
      ...rest,
    });
    messages.set(messagePath(ref), {
      ...common,
      guildId,
      channelId: ref.channel,
      editedTimestamp: wireNull,
      system: false,
      webhookId: wireNull,
      ...native,
    });
  }
  const reply = { type: MessageType.Reply };
  const reference = { type: MessageReferenceType.Default };
  add(item, { ...reply, message_reference: reference }, { ...reply, reference });
  add(prior);
  const gateway = () => sourceCheck(client, subject, read);
  return {
    auth,
    scheduled: () => scheduledSourceCheck(read),
    denied,
    add,
    child,
    calls,
    messages,
    gateway,
    checks: () => [restSourceCheck(subject, read), gateway()],
    async [Symbol.asyncDispose]() {
      if (previous === undefined) delete process.env.DISCORD_BOT_CLIENT_ID;
      else process.env.DISCORD_BOT_CLIENT_ID = previous;
      await client.destroy();
    },
  };
}

test("each reader checks permissions lazily once per batch and reads only its parent and thread", async () => {
  await using box = fixture();
  const readers = box.checks();
  expect(box.calls).toHaveLength(0);
  for (const check of readers) {
    expect(await Promise.all([check(prior), check(item)])).toEqual([true, true]);
    expect(await check({ ...item, channel: "100000000000000099" })).toBe(false);
  }
  expect(box.calls.filter((path) => path === "/users/@me")).toHaveLength(2);
  expect(box.calls.filter((path) => path.includes("/messages/"))).toHaveLength(4);
});

test("delivery checks current membership and the destination audience after recall", async () => {
  await using box = fixture();
  for (const check of box.checks()) expect(await check(item)).toBe(true);
  box.auth.membership.roles = [];
  for (const check of box.checks()) expect(await check(item)).toBe(false);
  box.auth.membership.roles = [organizerRole];
  box.auth.overwrites.push({ id: author, type: 1, allow: view, deny: "0" });
  for (const check of box.checks()) expect(await check(item)).toBe(false);
  expect(box.calls.filter((path) => path.includes("/messages/"))).toHaveLength(2);
});

for (const id of [requester, bot]) {
  test(
    "both readers stop when history access is revoked for " +
      (id === bot ? "the bot" : "the requester"),
    async () => {
      await using box = fixture();
      box.denied.add(id);
      expect(await box.gateway()(item)).toBe(false);
      box.denied.clear();
      const existing = box.auth.overwrites.find((entry) => entry.id === id);
      if (existing) existing.deny = history;
      else box.auth.overwrites.push({ id, type: 1, allow: "0", deny: history });
      for (const check of box.checks()) expect(await check(item)).toBe(false);
      expect(box.calls.filter((path) => path.includes("/messages/"))).toHaveLength(0);
    },
  );
}

test("private or reparented threads cannot supply project evidence", async () => {
  await using box = fixture();
  Object.assign(box.child, { type: ChannelType.PrivateThread });
  expect(await box.gateway()(item)).toBe(false);
  box.auth.child.parent_id = author;
  for (const check of box.checks()) expect(await check(item)).toBe(false);
  expect(box.calls.filter((path) => path.includes("/messages/"))).toHaveLength(0);
});

test("both readers reject missing, edited, automated, forwarded or misattributed sources", async () => {
  await using box = fixture();
  for (const check of box.checks()) expect(await check(item)).toBe(true);
  box.auth.responses.delete(messagePath(item));
  box.messages.delete(messagePath(item));
  for (const check of box.checks()) expect(await check(item)).toBe(false);
  for (const [rest, native] of [
    [{ edited_timestamp: undefined }, { editedTimestamp: undefined }],
    [{ edited_timestamp: "2026-11-01T17:00:00Z" }, { editedTimestamp: Date.now() }],
    [{ webhook_id: bot }, { webhookId: bot }],
    [
      { message_reference: { type: MessageReferenceType.Forward } },
      { reference: { type: MessageReferenceType.Forward } },
    ],
    [{ type: MessageType.ChannelPinnedMessage }, { system: true }],
    [{ channel_id: parent }, { channelId: parent }],
    [{ guild_id: author }, { guildId: author }],
    [{ author: { id: author, bot: true } }],
    [{ author: { id: requester, bot: false } }],
    [{ id: prior.source }],
    [{ content: " " }],
  ]) {
    box.add(item, rest, native);
    for (const check of box.checks()) expect(await check(item)).toBe(false);
  }
});

test("sibling evidence must be a public thread of the same explicitly shared project", async () => {
  await using box = fixture();
  configure(parent, false, true);
  const sibling = { ...item, channel: "100000000000000099" };
  const room = { ...box.auth.child, id: sibling.channel };
  box.auth.responses.set("/channels/" + sibling.channel, room);
  box.add(sibling);
  for (const check of box.checks()) {
    expect(await check({ ...sibling, parent })).toBe(true);
    expect(await check({ ...sibling, parent: sibling.channel })).toBe(false);
  }
  box.denied.add(requester);
  expect(await box.gateway()({ ...sibling, parent })).toBe(false);
  box.denied.clear();
  for (const update of [
    { type: ChannelType.PrivateThread },
    { parent_id: sibling.source },
    { guild_id: sibling.source },
    { id: parent },
  ]) {
    box.auth.responses.set("/channels/" + sibling.channel, { ...room, ...update });
    for (const check of box.checks()) expect(await check({ ...sibling, parent })).toBe(false);
  }
});

test("consolidation checks the bot and parent audience once per pass, without a member role", async () => {
  await using box = fixture();
  configure(parent, false, true);
  const check = box.scheduled();
  expect(await check({ ...item, parent })).toBe(true);
  expect(await check({ ...prior, parent })).toBe(true);
  expect(box.calls.filter((path) => path === "/users/@me")).toHaveLength(1);
  expect(box.calls.some((path) => path.includes("/members/"))).toBe(false);
  expect(await check(item)).toBe(false);
  box.auth.child.parent_id = "100000000000000099";
  expect(await box.scheduled()({ ...item, parent })).toBe(false);
  box.auth.child.parent_id = parent;
  box.auth.overwrites.push({ id: author, type: 1, allow: view, deny: "0" });
  expect(await box.scheduled()({ ...item, parent })).toBe(false);
  box.auth.overwrites.pop();
  box.auth.responses.set("/users/@me", { id: requester, bot: true });
  expect(await box.scheduled()({ ...item, parent })).toBe(false);
});

test("public schedules require public visibility and history access", async () => {
  await using box = fixture();
  configure(parent, true, true);
  expect(await box.scheduled()({ ...item, parent })).toBe(false);
  const everyone = box.auth.overwrites.find((entry) => entry.id === guildId);
  if (!everyone) return panic("Missing everyone role");
  everyone.deny = "0";
  everyone.allow = view;
  expect(await box.scheduled()({ ...item, parent })).toBe(true);
  everyone.deny = history;
  expect(await box.scheduled()({ ...item, parent })).toBe(false);
});
