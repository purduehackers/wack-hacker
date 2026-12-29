import { expect, test } from "bun:test";

import {
  discordAuth,
  guildId,
  hasCapability,
  isConnectionUrl,
  organizerAudience,
  organizerRole,
  parentChannel,
  projectServices,
  recheckCapability,
  roles,
  sessionCapability,
} from "../shared/access.ts";
import { recheckMember } from "../shared/discord-members.ts";
import { wireNull } from "../shared/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

test("only a verified guild organizer can discover organization reads", () => {
  expect(hasCapability(organizer, "organization.read")).toBe(true);
  for (const denied of [
    undefined,
    wireNull,
    { ...organizer, authenticator: "other" },
    { ...organizer, principalType: "app" },
    { ...organizer, principalId: "00000000000000000" },
    { ...organizer, principalId: "18446744073709551616" },
    { ...organizer, attributes: { guildId } },
    { ...organizer, attributes: { guildId, organizer: "true" } },
    { ...organizer, attributes: { ...organizer.attributes, organizer: ["true"] } },
    { ...organizer, attributes: { ...organizer.attributes, guildId: "100000000000000002" } },
    discordAuth({ ...pilot, parent: "100000000000000007" }),
    discordAuth({ ...pilot, thread: "18446744073709551616" }),
  ])
    expect(hasCapability(denied, "organization.read")).toBe(false);
});

test("steering and role loss cannot borrow an earlier organizer's credentials", () => {
  const initial = { current: organizer, initiator: organizer };
  const member = discordAuth({ ...pilot, organizer: false });
  const other = discordAuth({ ...pilot, owner: "100000000000000008" });
  const name = "organization.read";
  expect(sessionCapability(initial, name)).toBe(true);
  expect(sessionCapability({ ...initial, current: member }, name)).toBe(false);
  expect(sessionCapability({ ...initial, current: other }, name)).toBe(false);
  expect(sessionCapability({ ...initial, steeredBy: [organizer, member] }, name)).toBe(false);
  expect(sessionCapability({ ...initial, steeredBy: [other] }, name)).toBe(false);
  expect(sessionCapability({ ...initial, initiator: wireNull }, name)).toBe(false);
});

test("missing, plaintext and credential-bearing MCP URLs fail closed", () => {
  expect(isConnectionUrl("https://cms.purduehackers.com/api/mcp")).toBe(true);
  for (const value of [
    undefined,
    "",
    "http://example.com",
    "https://key@example.com",
    "https://example.com/mcp?key=fake",
  ]) {
    expect(isConnectionUrl(value)).toBe(false);
  }
});

test("the project service audience exception cannot grant user access or move to a different room", async () => {
  const channel = "1463772489380401310";
  const client = "1587315053214965762";
  process.env.DISCORD_BOT_CLIENT_ID = client;
  process.env.DISCORD_CHANNEL_IDS = channel;
  process.env.ORGANIZER_CHANNEL_IDS = channel;
  const actor = discordAuth({ ...pilot, parent: channel, thread: channel });
  const permissions = [guildId, organizerRole, projectServices].map((id) => ({
    id,
    permissions: "0",
  }));
  const entries = [
    { id: guildId, type: 0, deny: "1024", allow: "0" },
    ...[organizerRole, projectServices].map((id) => ({ id, type: 0, deny: "0", allow: "1024" })),
  ];
  const room = { id: channel, type: 0, guild_id: guildId, permission_overwrites: entries };
  const acl = parentChannel.parse(room).permission_overwrites;
  const known = roles.parse(permissions);
  expect(organizerAudience(acl, known, client, channel)).toBe(true);
  expect(organizerAudience(acl, known, client, pilot.parent)).toBe(false);
  expect(organizerAudience(acl, known, pilot.owner, channel)).toBe(false);
  expect(organizerAudience(acl, known.slice(0, 2), client, channel)).toBe(false);
  const granted = [projectServices, organizerRole];
  const data = new Map<string, unknown>([
    ["/users/@me", { id: client, bot: true }],
    ["/guilds/" + guildId + "/roles", permissions],
    [
      "/guilds/" + guildId + "/members/" + pilot.owner,
      { user: { id: pilot.owner }, roles: granted },
    ],
    ["/channels/" + channel, room],
  ]);
  const access = () =>
    recheckCapability(actor, "organization.read", async (path) => data.get(path));
  expect(await access()).toBe(true);
  const target = { ...pilot, parent: channel, thread: channel };
  const read = async (path: string) => data.get(path);
  process.env.DISCORD_BOT_CLIENT_ID = bot;
  expect(await recheckMember(target, read, bot)).toBe(false);
  data.set("/users/@me", { id: bot, bot: true });
  expect(await recheckMember(target, read)).toBe(false);
  expect(await recheckMember(target, read, client)).toBe(false);
  expect(await recheckMember(target, read, bot)).toBe(true);
  expect(await access()).toBe(false);
  granted.pop();
  expect(await recheckMember(target, read, bot)).toBe(false);
  data.set("/users/@me", { id: client, bot: true });
  process.env.DISCORD_BOT_CLIENT_ID = client;
  expect(await access()).toBe(false);
  granted.push(organizerRole);
  entries.push({ id: pilot.owner, type: 1, allow: "1024", deny: "0" });
  expect(await access()).toBe(false);
});

test("an invalid member or channel ID cannot trigger Discord requests", async () => {
  const reads: string[] = [];
  for (const key of ["owner", "parent", "thread"]) {
    const allowed = await recheckMember({ ...pilot, [key]: "../roles" }, async (path) =>
      reads.push(path),
    );
    expect(allowed).toBe(false);
  }
  expect(reads).toEqual([]);
});
