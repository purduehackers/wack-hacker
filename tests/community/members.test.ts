/** @fileoverview Exercise the Discord role and moderation policies with an isolated guild. */
import { expect, mock, test } from "bun:test";

import { panic } from "better-result";
import { Client, Message, MessageType, SnowflakeUtil } from "discord.js";

import { DISCORD_IDS } from "../../gateway/community/core/discord/index.ts";
import { duringHackNight } from "../../gateway/community/events/bhee-ping.ts";
import { praise, preference } from "../../gateway/community/events/praise.ts";
import { moderationPolicy } from "../../gateway/community/members.ts";
import { guildId } from "../../shared/access.ts";
import { wireNull } from "../../shared/wire.ts";

const owner = "100000000000000001";
const source = "100000000000000002";
const destination = "100000000000000003";
const visitor = "100000000000000004";
const bot = "100000000000000005";
const text = "wackity hackity praise me";
const dismissal = "wackity hackity go away";
const role = DISCORD_IDS.roles.WACKY;

test("the alert requires a live, private, authorized destination and explicit removal ownership", () => {
  const config = {
    DISCORD_CHANNEL_IDS: [source, destination],
    ORGANIZER_CHANNEL_IDS: [destination],
    DISCORD_BOT_TOKEN: "fixture",
    DISCORD_BOT_CLIENT_ID: bot,
    AGENT_URL: "http://127.0.0.1",
    AGENT_INGRESS_SECRET: crypto.randomUUID(),
    REDIS_URL: "redis://127.0.0.1",
  };
  expect(moderationPolicy(config, source, source)).toBe("unavailable");
  expect(moderationPolicy(config, visitor, source)).toBe("unavailable");
  expect(
    moderationPolicy(
      {
        ...config,
        WACK_CONVERSATION: { [destination]: "shadow" },
      },
      destination,
      source,
    ),
  ).toBe("unavailable");
  const policy = moderationPolicy(config, destination, [source, visitor].join(","));
  if (policy === "unavailable") return panic("Missing moderation policy");
  expect(policy.observe(source)).toBe(true);
  expect(policy.observe(destination)).toBe(true);
  expect(policy.owns(destination)).toBe(false);
  expect(policy.owns(source)).toBe(true);
  expect(policy.owns(visitor)).toBe(false);
});

test("Hack Night entry alerts use the Indianapolis clock across seasons", () => {
  for (const stamp of ["2027-01-16T01:00:00Z", "2027-06-12T00:00:00Z"]) {
    const start = Date.parse(stamp);
    expect(duringHackNight(new Date(start - 1))).toBe(false);
    expect(duringHackNight(new Date(start))).toBe(true);
    expect(duringHackNight(new Date(start + 36_000_000 - 1))).toBe(true);
    expect(duringHackNight(new Date(start + 36_000_000))).toBe(false);
  }
});

test("praise requires an explicit self-service command", () => {
  const message = {
    author: { bot: false },
    guildId,
    type: MessageType.Default,
    content: text,
    webhookId: wireNull,
    editedTimestamp: wireNull,
  } as const;
  expect(preference(message)).toBe("grant");
  expect(preference({ ...message, content: dismissal })).toBe("revoke");
  for (const change of [
    { content: "they said " + text },
    { content: text + " <@" + visitor + ">" },
    { author: { bot: true } },
    { webhookId: visitor },
    { type: MessageType.Reply },
    { guildId: visitor },
    { editedTimestamp: 1 },
  ])
    expect(preference({ ...message, ...change })).toBe("ignore");
});

function fixture() {
  const client = new Client<true>({ intents: [] });
  const held = new Set<string>();
  const add = mock(async (id: string) => held.add(id));
  const remove = mock(async (id: string) => held.delete(id));
  const react = mock(async (_emoji: string) => {});
  const renew = mock(async () => true);
  const member = {
    id: owner,
    user: { bot: false },
    pending: false,
    roles: { add, remove, cache: held },
  };
  const definition = { id: role, editable: true, managed: false, permissions: { bitfield: 0n } };
  const grants = new Map<string, { allow: { bitfield: bigint } }>();
  const guild = {
    id: guildId,
    members: { fetch: async () => member, resolve: () => member },
    roles: { fetch: async () => definition },
    channels: { fetch: async () => [{ permissionOverwrites: { cache: grants } }] },
  };
  const message = Reflect.construct(Message, [
    client,
    {
      id: SnowflakeUtil.generate().toString(),
      guild_id: guildId,
      channel_id: source,
      type: MessageType.Default,
      content: text,
      author: { id: owner, username: "member", bot: false },
    },
  ]);
  if (!(message instanceof Message) || !message.inGuild()) return panic("Expected a guild message");
  Object.assign(message, { react });
  Object.assign(client.channels, {
    resolve: () => ({ guild, messages: { fetch: async () => message } }),
  });
  return {
    add,
    remove,
    member,
    renew,
    definition,
    grants,
    react,
    dispatch: async (content = text) => {
      message.content = content;
      return praise.handle(message, { client, botUserId: bot, isBotMention: false, renew });
    },
    async [Symbol.asyncDispose]() {
      await client.destroy();
    },
  };
}

test("each self-service command changes only the author's WACKY role once", async () => {
  await using box = fixture();
  await box.dispatch();
  await box.dispatch();
  await box.dispatch(dismissal);
  await box.dispatch(dismissal);
  expect(box.add.mock.calls).toEqual([[role]]);
  expect(box.remove.mock.calls).toEqual([[role]]);
  expect(box.react).toHaveBeenCalledTimes(2);
});

test("WACKY grants fail closed on privileged roles, identity mismatch or loss of the lease", async () => {
  await using box = fixture();
  box.definition.permissions.bitfield = 8n;
  await box.dispatch();
  box.definition.permissions.bitfield = 0n;
  box.grants.set(role, { allow: { bitfield: 1024n } });
  await box.dispatch();
  box.grants.clear();
  box.member.id = visitor;
  await box.dispatch();
  box.member.id = owner;
  box.renew.mockResolvedValue(false);
  await box.dispatch();
  expect(box.add).not.toHaveBeenCalled();
  expect(box.react).not.toHaveBeenCalled();
});
