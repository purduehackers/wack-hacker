/** @fileoverview Run the real discord.js request and permission code against an in-memory guild. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { panic, Result } from "better-result";
import {
  AuditLogEvent,
  ChannelType,
  Client,
  MessageFlags,
  PermissionFlagsBits as permission,
  Routes,
} from "discord.js";

import { perform, reconcile } from "../gateway/effect-provider.ts";
import { guildId, organizerRole, projectServices } from "../shared/access.ts";
import * as mcp from "../shared/discord-mcp.ts";
import type { Effect } from "../shared/effects.ts";
import { channelPolicy } from "../shared/policy.ts";
import { bot, pilot, usePolicyFixture } from "./policy-fixture.ts";

const { parent } = pilot;
const id = "ab".repeat(32);
const user = "100000000000000005";
const roleId = "100000000000000006";
const botRole = "100000000000000007";
const receipt = "100000000000000008";
const announce = {
  kind: "announce",
  content: "@everyone and <@" + user + "> bring your badges!",
} as const;
const topic = { kind: "topic", previous: "current ", topic: "next" } as const;
const grant = { kind: "grant", memberId: user, roleId } as const;
const reason = "Wack action " + id;
const nonce = "e" + id.slice(0, 24);
const author = { id: bot, bot: true, username: "Wack" };
const message = { id: receipt, author, content: announce.content, channel_id: parent, nonce };
const audit = { id: receipt, reason, user_id: bot };
const view = String(permission.ViewChannel);
const previous = process.env.WACK_GRANT_ROLE_IDS;

usePolicyFixture();
beforeEach(() => {
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [parent]: { ...channelPolicy(parent), capabilities: ["organization.write"] },
  });
  process.env.WACK_GRANT_ROLE_IDS = botRole + ", " + roleId;
});
afterEach(() => {
  if (previous === undefined) delete process.env.WACK_GRANT_ROLE_IDS;
  else process.env.WACK_GRANT_ROLE_IDS = previous;
});

function role(id: string, position: number, permissions = 0n) {
  return { id, position, permissions: String(permissions), name: id, managed: false };
}

function guild(roomId: string, botId: string) {
  const identity = { ...author, id: botId };
  const candidate = role(roleId, 1);
  const manager = role(
    botRole,
    5,
    permission.SendMessages |
      permission.ReadMessageHistory |
      permission.ManageChannels |
      permission.ManageRoles |
      permission.ViewAuditLog,
  );
  const roles = [role(guildId, 0), role(organizerRole, 3), candidate, manager];
  const member = {
    user: { id: user, username: "Alice", bot: false },
    roles: [guildId],
    pending: false,
  };
  const room = {
    id: roomId,
    guild_id: guildId,
    type: ChannelType.GuildText,
    topic: topic.previous,
    permission_overwrites: [
      { id: guildId, type: 0, deny: view, allow: "0" },
      { id: organizerRole, type: 0, deny: "0", allow: view },
      { id: botId, type: 1, deny: "0", allow: view },
    ],
  };
  const channels = [room];
  const history: unknown[] = [];
  const entries: unknown[] = [];
  const reads = new Map<string, unknown>([
    [Routes.user(botId), identity],
    [Routes.guild(guildId), { id: guildId, roles, features: [], owner_id: pilot.owner }],
    [Routes.channel(roomId), room],
    [Routes.guildRoles(guildId), roles],
    [Routes.guildChannels(guildId), channels],
    [Routes.guildMember(guildId, botId), { user: identity, roles: [botRole] }],
    [Routes.guildMember(guildId, user), member],
    [Routes.channelMessages(roomId), history],
    [
      Routes.guildAuditLog(guildId),
      { audit_log_entries: entries, guild_scheduled_events: [], auto_moderation_rules: [] },
    ],
  ]);
  return { candidate, manager, member, room, channels, reads, history, entries, roles, identity };
}

async function fixture(channel = parent, botId = bot) {
  const model = guild(channel, botId);
  const requests: string[] = [];
  const writes: { path: string; method: string; headers: unknown; body: unknown }[] = [];
  const state = { allow: true, reply: () => Response.json(message) };
  const remote = spyOn(mcp, "runDiscord").mockResolvedValue(Result.err(mcp.unconfirmed()));
  const client = new Client<true>({
    intents: [],
    rest: {
      async makeRequest(url, options) {
        const path = URL.parse(url)?.pathname.replace("/api/v10", "") ?? "";
        const method = options.method ?? "GET";
        requests.push(method + " " + path);
        if (method === "GET")
          return model.reads.has(path)
            ? Response.json(model.reads.get(path))
            : new Response("", { status: 403 });
        writes.push({ path, method, headers: options.headers, body: options.body });
        return state.reply();
      },
    },
  });
  client.rest.setToken("fixture");
  const ready = await Result.tryPromise(async () => {
    Object.assign(client, { user: await client.users.fetch(botId), token: "fixture" });
    await client.guilds.fetch(guildId);
  });
  if (Result.isError(ready)) return panic("Invalid guild fixture");
  async function authorize() {
    requests.push("authorized");
    return state.allow;
  }
  return {
    ...model,
    requests,
    writes,
    remote,
    state,
    run: (input: Effect, check = authorize) => perform(client, channel, input, id, check),
    recover: (input: Effect) => reconcile(client, channel, input, id, authorize),
    async [Symbol.asyncDispose]() {
      remote.mockRestore();
      await client.destroy();
    },
  };
}

test("a single announcement is exact, quiet, bound to the parent and acknowledged by Discord", async () => {
  await using box = await fixture();
  expect(await box.run(announce)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:message:" + receipt,
  });
  expect(box.requests.slice(-2)).toEqual(["authorized", "POST " + Routes.channelMessages(parent)]);
  expect(box.writes).toMatchObject([
    {
      path: Routes.channelMessages(parent),
      body: JSON.stringify({
        content: announce.content,
        nonce,
        enforce_nonce: true,
        flags: MessageFlags.SuppressNotifications | MessageFlags.SuppressEmbeds,
        allowed_mentions: { parse: [], replied_user: false },
      }),
    },
  ]);
});

test("a stale writer, permission loss or a newly public destination prevents dispatch", async () => {
  await using box = await fixture();
  box.state.allow = false;
  for (const input of [announce, topic, grant])
    expect((await box.run(input)).status).toBe("failed");
  box.state.allow = true;
  box.manager.permissions = "0";
  for (const input of [announce, topic, grant])
    expect((await box.run(input)).status).toBe("failed");
  box.manager.permissions = String(permission.SendMessages);
  box.room.permission_overwrites.push({ id: user, type: 1, allow: view, deny: "0" });
  expect((await box.run(announce)).status).toBe("failed");
  box.room.permission_overwrites.pop();
  box.room.permission_overwrites.shift();
  expect((await box.run(announce)).status).toBe("failed");
  expect(box.writes).toHaveLength(0);
});

test("only the authenticated pilot bot and explicitly enabled organizer channel may act", async () => {
  await using box = await fixture();
  process.env.DISCORD_BOT_CLIENT_ID = user;
  expect((await box.run(announce)).status).toBe("failed");
  process.env.DISCORD_BOT_CLIENT_ID = bot;
  process.env.WACK_CHANNEL_POLICY = "{}";
  expect((await box.run(announce)).status).toBe("failed");
  process.env.ORGANIZER_CHANNEL_IDS = "";
  expect((await box.run(announce)).status).toBe("failed");
  expect(box.writes).toHaveLength(0);
});

test("both applications enforce the same audience in the private project room", async () => {
  const project = "1463772489380401310";
  const devver = "1587315053214965762";
  const policy = channelPolicy(parent);
  for (const [channel, botId] of [
    [project, devver],
    [project, bot],
    [parent, devver],
  ] as const) {
    process.env.DISCORD_CHANNEL_IDS = channel;
    process.env.ORGANIZER_CHANNEL_IDS = channel;
    process.env.DISCORD_BOT_CLIENT_ID = botId;
    process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [channel]: policy });
    await using box = await fixture(channel, botId);
    const ack = { ...message, channel_id: channel, author: box.identity };
    box.state.reply = () => Response.json(ack);
    box.history.push(ack);
    box.roles.push(role(projectServices, 1));
    box.room.permission_overwrites.push({ id: projectServices, type: 0, allow: view, deny: "0" });
    const approved = channel === project;
    expect((await box.run(announce)).status).toBe(approved ? "confirmed" : "failed");
    expect((await box.recover(announce)).status).toBe(approved ? "confirmed" : "unknown");
    box.room.permission_overwrites.push({ id: user, type: 1, allow: view, deny: "0" });
    expect((await box.run(announce)).status).toBe("failed");
    expect(await box.recover(announce)).toEqual({ status: "unknown" });
    expect(box.writes).toHaveLength(Number(approved));
  }
});

test("a changed policy or failed check at the dispatch boundary cannot release a write", async () => {
  await using box = await fixture();
  const revoked = await box.run(grant, async () => {
    delete process.env.WACK_GRANT_ROLE_IDS;
    return true;
  });
  expect(revoked.status).toBe("failed");
  const disabled = await box.run(topic, async () => {
    process.env.WACK_CHANNEL_POLICY = "{}";
    return true;
  });
  expect(disabled.status).toBe("failed");
  expect(box.writes).toHaveLength(0);
});

test("a missing channel, wrong guild or thread cannot receive an organizer announcement", async () => {
  await using box = await fixture();
  box.reads.delete(Routes.channel(parent));
  expect((await box.run(announce)).status).toBe("failed");
  box.reads.set(Routes.channel(parent), { ...box.room, guild_id: pilot.thread });
  expect((await box.run(announce)).status).toBe("failed");
  box.reads.set(Routes.channel(parent), { ...box.room, type: ChannelType.PublicThread });
  expect((await box.run(announce)).status).toBe("failed");
  expect(box.writes).toHaveLength(0);
});

test("a topic compares the full previous value and requires an exact update response", async () => {
  await using box = await fixture();
  expect((await box.run({ ...topic, previous: "current" })).status).toBe("failed");
  expect(box.writes).toHaveLength(0);
  expect(box.remote).not.toHaveBeenCalled();
  const channel = { id: parent, guild_id: guildId, type: ChannelType.GuildText };
  box.remote.mockResolvedValue(Result.ok({ channel: { ...channel, topic: "wrong" } }));
  expect((await box.run(topic)).status).toBe("unknown");
  box.remote.mockResolvedValue(Result.ok({ channel: { ...channel, topic: topic.topic } }));
  expect(await box.run(topic)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:topic:" + parent + ":" + id,
  });
  expect(box.remote).toHaveBeenCalledWith(
    "edit_channel",
    { channel_id: parent, topic: topic.topic, reason },
    expect.any(AbortSignal),
  );
});

test("an allowlist never grants managed, privileged, protected, or channel-specific access", async () => {
  await using box = await fixture();
  delete process.env.WACK_GRANT_ROLE_IDS;
  expect((await box.run(grant)).status).toBe("failed");
  box.roles.push(role(projectServices, 1));
  process.env.WACK_GRANT_ROLE_IDS = [guildId, organizerRole, projectServices, roleId].join(",");
  for (const protectedId of [guildId, organizerRole, projectServices])
    expect((await box.run({ ...grant, roleId: protectedId })).status).toBe("failed");
  box.candidate.managed = true;
  expect((await box.run(grant)).status).toBe("failed");
  box.candidate.managed = false;
  box.candidate.permissions = String(permission.Administrator);
  expect((await box.run(grant)).status).toBe("failed");
  box.candidate.permissions = "0";
  box.candidate.position = 8;
  expect((await box.run(grant)).status).toBe("failed");
  box.candidate.position = 1;
  box.channels.push({
    ...box.room,
    id: pilot.thread,
    permission_overwrites: [{ id: roleId, type: 0, allow: view, deny: "0" }],
  });
  expect((await box.run(grant)).status).toBe("failed");
  expect(box.writes).toHaveLength(0);
});

test("only an eligible human can receive a single permissionless role with an MCP receipt", async () => {
  await using box = await fixture();
  box.member.pending = true;
  expect((await box.run(grant)).status).toBe("failed");
  box.member.pending = false;
  box.member.roles.push(roleId);
  expect((await box.run(grant)).status).toBe("failed");
  box.member.roles.pop();
  expect((await box.run({ ...grant, memberId: bot })).status).toBe("failed");
  expect(box.remote).not.toHaveBeenCalled();
  box.remote.mockResolvedValue(Result.ok({ success: true }));
  expect(await box.run(grant)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:grant:" + user + ":" + roleId + ":" + id,
  });
  expect(box.remote).toHaveBeenCalledWith(
    "assign_role",
    { guild_id: guildId, user_id: user, role_id: roleId, reason },
    expect.any(AbortSignal),
  );
});

test("Discord timeouts, MCP errors and invalid responses cannot replay a reserved write", async () => {
  await using box = await fixture();
  box.state.reply = () => {
    AbortSignal.abort().throwIfAborted();
    return Response.json(message);
  };
  expect((await box.run(announce)).status).toBe("unknown");
  expect((await box.run(topic)).status).toBe("unknown");
  box.state.reply = () =>
    Response.json({ code: 50_013, message: "Missing permissions" }, { status: 403 });
  expect((await box.run(announce)).status).toBe("failed");
  expect((await box.run(grant)).status).toBe("unknown");
  box.state.reply = () => Response.json({ ...message, channel_id: pilot.thread });
  expect((await box.run(announce)).status).toBe("unknown");
  expect(box.writes).toHaveLength(3);
  expect(box.remote).toHaveBeenCalledTimes(2);
});

test("an uncertain message needs its exact author, nonce, destination and text for recovery", async () => {
  await using box = await fixture();
  box.history.push(
    { ...message, nonce: "different" },
    { ...message, author: { ...author, id: user } },
    { ...message, content: "edited" },
    { ...message, webhook_id: user },
    { ...message, channel_id: pilot.thread },
  );
  expect((await box.recover(announce)).status).toBe("unknown");
  box.history.push(message);
  box.state.allow = false;
  expect((await box.recover(announce)).status).toBe("unknown");
  box.state.allow = true;
  expect(await box.recover(announce)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:message:" + receipt,
  });
  expect(box.writes).toHaveLength(0);
});

test("read-only recovery requires the matching audit reason, executor, target and change", async () => {
  await using box = await fixture();
  const edit = {
    ...audit,
    action_type: AuditLogEvent.ChannelUpdate,
    target_id: parent,
    changes: [{ key: "topic", old_value: topic.previous, new_value: topic.topic }],
  };
  const add = {
    ...audit,
    action_type: AuditLogEvent.MemberRoleUpdate,
    target_id: user,
    changes: [{ key: "$add", new_value: [{ id: roleId, name: "Hack" }] }],
  };
  box.entries.push(
    { ...edit, user_id: user },
    { ...edit, target_id: pilot.thread },
    { ...edit, reason: "different" },
    { ...add, changes: [{ key: "$add", new_value: [{ id: organizerRole }] }] },
  );
  expect((await box.recover(topic)).status).toBe("unknown");
  expect((await box.recover(grant)).status).toBe("unknown");
  box.entries.splice(0, box.entries.length, edit);
  expect(await box.recover(topic)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:audit:" + receipt,
  });
  box.entries.splice(0, box.entries.length, add);
  expect(await box.recover(grant)).toEqual({
    status: "confirmed",
    providerReceipt: "discord:audit:" + receipt,
  });
  expect(box.writes).toHaveLength(0);
});
