/** @fileoverview Exercise Eve discovery and fresh Discord permissions without a real guild or provider. */
import { expect, spyOn, test } from "bun:test";

import { panic } from "better-result";
import type { DynamicContext } from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView } from "eve/events";

import cms, { publicEvent } from "../agent/connections/cms.ts";
import discord, { hackNights } from "../agent/connections/discord.ts";
import { resolveWorkspace, runWorkspaceCommand } from "../agent/lib/sandbox/workflow-service.ts";
import { settings } from "../gateway/settings.ts";
import { dynamicEvaluate } from "../node_modules/eve/dist/src/dynamic/definition.js";
import {
  capabilities,
  discordAuth,
  discordRead,
  guildId,
  hasCapability,
  organizerRole,
  recheckAudience,
  recheckCapability,
} from "../shared/access.ts";
import {
  capability,
  channelPolicy,
  effectiveCapabilities,
  organizerDestination,
  publicProjectReview,
  type ChannelPolicy,
} from "../shared/policy.ts";
import { wireNull } from "../shared/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

const { parent, owner, thread } = pilot;
const other = "100000000000000008";
const policy: ChannelPolicy = {
  environment: "organizer",
  initiative: "assist",
  memory: "review",
  capabilities: capability.options,
  cooldownSeconds: 60,
  dailyBudget: 2,
};

function configure(overrides: Partial<ChannelPolicy> = {}) {
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [parent]: { ...policy, ...overrides } });
}

test("existing pilots remain reactive, and writes require explicit policy", () => {
  expect(channelPolicy(parent)).toEqual({
    environment: "organizer",
    initiative: "off",
    memory: "ephemeral",
    capabilities: ["public.read", "public.create", "organization.read", "workspace.virtual"],
    cooldownSeconds: 0,
    dailyBudget: 0,
  });
  expect(channelPolicy(other).capabilities).toEqual([]);
  expect(hasCapability(organizer, "organization.write")).toBe(false);
  configure();
  expect(hasCapability(organizer, "organization.write")).toBe(true);
  const member = discordAuth({ ...pilot, organizer: false });
  expect(capabilities(member)).toEqual(["public.read", "public.create"]);
  process.env.ORGANIZER_CHANNEL_IDS = "";
  expect(capabilities(organizer)).toEqual([]);
  expect(capabilities(member)).toEqual([]);
  configure({ environment: "help" });
  expect(capabilities(member)).toEqual(["public.read", "public.create"]);
  process.env.WACK_NATIVE_SANDBOX = "1";
  expect(capabilities(member)).toEqual(["public.read", "public.create", "workspace.native"]);
});

test("invalid, unknown or unscoped pilot settings fail closed", () => {
  const env = {
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_BOT_TOKEN: "fake",
    DISCORD_CHANNEL_IDS: parent,
    ORGANIZER_CHANNEL_IDS: parent,
    AGENT_URL: "https://example.org",
    AGENT_INGRESS_SECRET: "s".repeat(32),
    REDIS_URL: "redis://127.0.0.1",
    WACK_CHANNEL_POLICY: JSON.stringify({ [parent]: policy }),
  };
  expect(settings.safeParse(env).data?.WACK_CHANNEL_POLICY?.[parent]).toEqual(policy);
  expect(settings.safeParse({ ...env, ORGANIZER_CHANNEL_IDS: other }).success).toBe(false);
  expect(settings.safeParse({ ...env, ORGANIZER_CHANNEL_IDS: "" }).success).toBe(false);
  for (const raw of [
    "invalid",
    "[]",
    JSON.stringify({ notAnId: policy }),
    ...[
      { dailyBudget: -1 },
      { cooldownSeconds: 1.5 },
      { capabilities: ["organization.delete"] },
      { capabilities: ["public.read", "public.read"] },
      { write: true },
      { initiative: "auto" },
    ].map((override) => JSON.stringify({ [parent]: { ...policy, ...override } })),
  ]) {
    process.env.WACK_CHANNEL_POLICY = raw;
    expect(settings.safeParse({ ...env, WACK_CHANNEL_POLICY: raw }).success).toBe(false);
    expect(capabilities(organizer)).toEqual([]);
  }
});

test("a pilot changed to social no longer shares organizer sessions", () => {
  const configured = {
    DISCORD_CHANNEL_IDS: [parent],
    ORGANIZER_CHANNEL_IDS: [parent],
  };
  expect(organizerDestination(parent, configured)).toBe(true);
  const social = { ...policy, environment: "social" as const };
  expect(
    organizerDestination(parent, { ...configured, WACK_CHANNEL_POLICY: { [parent]: social } }),
  ).toBe(false);
  configure(social);
  expect(capabilities(organizer)).toEqual([]);
  expect(capabilities(discordAuth({ ...pilot, organizer: false }))).toEqual([
    "public.read",
    "public.create",
  ]);
});

test("workflow, provider and audience are independent ceilings on a principal", () => {
  const scope = {
    principal: { kind: "member" as const, userId: owner },
    organizer: true,
    audience: "organizers" as const,
    channel: policy,
    workflow: capability.options,
    provider: capability.options,
  };
  expect(effectiveCapabilities(scope)).toEqual(capability.options);
  expect(
    effectiveCapabilities({
      ...scope,
      provider: ["public.create", "organization.read"],
      workflow: ["public.create", "history.search"],
    }),
  ).toEqual(["public.create"]);
  expect(effectiveCapabilities({ ...scope, audience: "public" })).toEqual([
    "public.read",
    "public.create",
    "workspace.native",
  ]);
  const routine = {
    ...scope,
    principal: { kind: "routine" as const, routineId: "help", occurrenceId: "today" },
  };
  expect(effectiveCapabilities(routine)).toEqual(["public.read", "public.create"]);
  for (const initiative of ["off", "observe"] as const)
    expect(effectiveCapabilities({ ...routine, channel: { ...policy, initiative } })).toEqual([]);
  expect(effectiveCapabilities({ ...routine, channel: { ...policy, dailyBudget: 0 } })).toEqual([]);
});

test("only project policy offers bounded public proposals, never review or organizational authority", () => {
  process.env.ORGANIZER_CHANNEL_IDS = "";
  const member = discordAuth({ ...pilot, organizer: false });
  configure({ environment: "project", memory: "project" });
  expect(capabilities(member)).toEqual([
    "public.read",
    "public.create",
    "workspace.virtual",
    "memory.propose",
  ]);
  configure({ environment: "project", memory: "ephemeral" });
  expect(hasCapability(member, "memory.propose")).toBe(false);
});

test("public virtual work requires explicit project, creation and workspace access at every layer", () => {
  process.env.ORGANIZER_CHANNEL_IDS = "";
  const member = discordAuth({ ...pilot, organizer: false });
  const both = ["workspace.virtual", "public.create"] satisfies ChannelPolicy["capabilities"];
  configure({ environment: "project", capabilities: both });
  expect(hasCapability(member, "workspace.virtual")).toBe(true);
  for (const environment of ["social", "help", "community"] as const) {
    configure({ environment, capabilities: both });
    expect(hasCapability(member, "workspace.virtual")).toBe(false);
  }
  for (const name of both) {
    configure({ environment: "project", capabilities: [name] });
    expect(hasCapability(member, "workspace.virtual")).toBe(false);
    const setup = {
      principal: { kind: "member", userId: owner } as const,
      audience: "public" as const,
      channel: { ...policy, environment: "project" as const },
      workflow: both,
      provider: both,
    };
    expect(effectiveCapabilities({ ...setup, workflow: [name] })).not.toContain(
      "workspace.virtual",
    );
    expect(effectiveCapabilities({ ...setup, provider: [name] })).not.toContain(
      "workspace.virtual",
    );
  }
});

const rolesPath = "/guilds/" + guildId + "/roles";
const userPath = "/guilds/" + guildId + "/members/" + owner;
const botPath = "/guilds/" + guildId + "/members/" + bot;
const parentPath = "/channels/" + parent;
const threadPath = "/channels/" + thread;
const grant = { id: organizerRole, type: 0, allow: "1024", deny: "0" };
const everyone = { id: guildId, type: 0, allow: "0", deny: "1024" };
const parentRoom = {
  id: parent,
  guild_id: guildId,
  type: 0,
  permission_overwrites: [everyone, grant, { ...grant, id: bot, type: 1 }],
};
const childRoom = { id: thread, guild_id: guildId, type: 11, parent_id: parent };

function discordFixture() {
  const records = new Map<string, unknown>([
    ["/users/@me", { id: bot, bot: true }],
    [userPath, { user: { id: owner }, roles: [organizerRole] }],
    [botPath, { user: { id: bot, bot: true }, roles: [] }],
    [
      rolesPath,
      [
        { id: guildId, permissions: "66560" },
        { id: organizerRole, permissions: "0" },
      ],
    ],
    [parentPath, parentRoom],
    [threadPath, childRoom],
  ]);
  return { records, read: async (path: string) => records.get(path) };
}

test("project review checks the live organizer role without granting it to the public session", async () => {
  process.env.ORGANIZER_CHANNEL_IDS = "";
  const current = discordAuth({ ...pilot, organizer: false });
  const { records, read } = discordFixture();
  records.set(parentPath, { ...parentRoom, permission_overwrites: [] });
  const project = { environment: "project", memory: "project" } as const;
  configure(project);
  expect(publicProjectReview(parent)).toBe(true);
  expect(hasCapability(current, "memory.review")).toBe(false);
  expect(await recheckCapability(current, "memory.review", read)).toBe(true);
  expect(await recheckCapability(organizer, "memory.review", read)).toBe(false);
  for (const name of [
    "history.search",
    "organization.read",
    "organization.draft",
    "organization.write",
  ] as const)
    expect(await recheckCapability(current, name, read)).toBe(false);
  for (const [path, value] of [
    [userPath, { user: { id: owner }, roles: [] }],
    [threadPath, { ...childRoom, parent_id: other }],
    [threadPath, { ...childRoom, type: 12 }],
    [botPath, { user: { id: bot }, roles: [] }],
    [
      rolesPath,
      [
        { id: guildId, permissions: "1024" },
        { id: organizerRole, permissions: "0" },
      ],
    ],
  ] as const) {
    const prior = records.get(path);
    records.set(path, value);
    expect(await recheckCapability(current, "memory.review", read)).toBe(false);
    records.set(path, prior);
  }
  for (const patch of [
    { memory: "ephemeral" },
    { memory: "review" },
    { environment: "community" },
    { capabilities: ["memory.propose"] },
    { capabilities: ["memory.review"] },
  ] satisfies Partial<ChannelPolicy>[]) {
    configure({ ...project, ...patch });
    expect(publicProjectReview(parent)).toBe(false);
    expect(await recheckCapability(current, "memory.review", read)).toBe(false);
  }
  configure(project);
  process.env.ORGANIZER_CHANNEL_IDS = parent;
  expect(publicProjectReview(parent)).toBe(false);
  expect(await recheckCapability(current, "memory.review", read)).toBe(false);
});

test("sensitive operations and final delivery refresh the actual role, guild and thread", async () => {
  configure();
  const { records, read } = discordFixture();
  for (const name of capability.options.filter((item) => item !== "workspace.native"))
    expect(await recheckCapability(organizer, name, read)).toBe(true);
  expect(await recheckAudience(organizer, read)).toBe(true);
  for (const [path, value] of [
    [userPath, { user: { id: owner }, roles: [] }],
    [userPath, { user: { id: other }, roles: [organizerRole] }],
    [userPath, { user: { id: owner, bot: true }, roles: [organizerRole] }],
    [userPath, { user: { id: owner }, roles: [organizerRole], pending: true }],
    [rolesPath, [{ id: guildId, permissions: "1024" }]],
    [parentPath, { ...parentRoom, guild_id: other }],
    [parentPath, { ...parentRoom, permission_overwrites: [] }],
    [
      parentPath,
      { ...parentRoom, permission_overwrites: [everyone, grant, { ...grant, id: other }] },
    ],
    [
      parentPath,
      { ...parentRoom, permission_overwrites: [everyone, grant, { ...grant, id: other, type: 1 }] },
    ],
    [
      parentPath,
      {
        ...parentRoom,
        permission_overwrites: [everyone, grant, { ...everyone, type: 1, id: owner }],
      },
    ],
    [
      parentPath,
      { ...parentRoom, permission_overwrites: [everyone, { ...grant, allow: "not a number" }] },
    ],
    [threadPath, { ...childRoom, parent_id: other }],
    [threadPath, { ...childRoom, type: 12 }],
    [threadPath, { ...childRoom, guild_id: other }],
    ["/users/@me", { id: other, bot: true }],
  ] as const) {
    const previous = records.get(path);
    records.set(path, value);
    expect(await recheckCapability(organizer, "organization.read", read)).toBe(false);
    expect(await recheckAudience(organizer, read)).toBe(false);
    records.set(path, previous);
  }
});

test("archived evidence requires current history access for both requester and bot", async () => {
  configure();
  const { records, read } = discordFixture();
  for (const id of [bot, owner]) {
    records.set(parentPath, {
      ...parentRoom,
      permission_overwrites: [
        everyone,
        grant,
        { ...grant, id: bot, type: 1, deny: id === bot ? "65536" : "0" },
        { ...everyone, id: owner, type: 1, deny: id === owner ? "65536" : "0" },
      ],
    });
    expect(await recheckCapability(organizer, "history.search", read)).toBe(false);
    expect(await recheckCapability(organizer, "memory.propose", read)).toBe(false);
    expect(await recheckCapability(organizer, "organization.read", read)).toBe(true);
  }
});

test("permission service errors, missing tokens and concurrent policy changes deny dispatch", async () => {
  expect(await recheckCapability(organizer, "workspace.virtual")).toBe(false);
  expect(
    await recheckCapability(organizer, "workspace.virtual", async () => panic("offline")),
  ).toBe(false);
  const { read } = discordFixture();
  expect(
    await recheckCapability(organizer, "workspace.virtual", async (path) => {
      configure({ capabilities: ["public.read"] });
      return read(path);
    }),
  ).toBe(false);
  expect(await discordRead("//other.example")).toEqual({});
});

test("bounded permission reads separate temporary unavailability from denial", async () => {
  process.env.DISCORD_BOT_TOKEN = "fixture";
  using cleanup = new DisposableStack();
  const read = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "0.001" } }))
    .mockResolvedValueOnce(
      new Response("", { status: 429, headers: { "X-RateLimit-Reset-After": "0.001" } }),
    )
    .mockResolvedValueOnce(Response.json({ id: bot }))
    .mockResolvedValueOnce(new Response("", { status: 403 }))
    .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "10" } }))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockRejectedValueOnce(new Error("network"));
  cleanup.defer(() => read.mockRestore());
  let failures = 0;
  const retry = () => {
    failures++;
  };
  expect(await discordRead("/users/@me", retry)).toEqual({ id: bot });
  expect(read).toHaveBeenCalledTimes(3);
  expect(await discordRead("/users/@me", retry)).toEqual({});
  expect(failures).toBe(0);
  for (const count of [1, 2, 3]) {
    expect(await discordRead("/users/@me", retry)).toEqual({});
    expect(failures).toBe(count);
  }
  expect(read).toHaveBeenCalledTimes(7);
});

function context(current: SessionAuthContext): DynamicContext {
  return {
    session: { id: "policy-test", auth: { current, initiator: current } },
    view: emptySessionView(),
    model: { id: "fixture" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now: new Date(0),
    messages: async () => [],
    memo: async () => panic("Unexpected cache"),
    getSandbox: async () => panic("Unexpected workspace"),
  };
}

function callback(toolName: string) {
  const ctx = context(organizer);
  return {
    session: { ...ctx.session, turn: { id: "turn", sequence: 1 } },
    callId: "call",
    toolName,
    toolInput: {},
    abortSignal: new AbortController().signal,
    getSandbox: ctx.getSandbox,
    channel: ctx.channel,
    getToken: async () => panic("Unexpected token access"),
    requireAuth: () => panic("Unexpected sign-in"),
    to: () => panic("Unexpected message"),
  };
}

test("an unavailable permission check blocks the virtual workspace before and after checkpointing", async () => {
  const call = callback("bash");
  const pin = { scope: "scope", generation: "rev", revision: 0 };
  await expect(resolveWorkspace(call)).rejects.toThrow("Invalid workspace authorization");
  await expect(
    runWorkspaceCommand(pin, { command: "echo hello" }, call, "workflow"),
  ).rejects.toThrow("Invalid workspace authorization");
});

test("native Eve approval hooks bind the qualified name and reject extra arguments and stale authority", async () => {
  const ctx = context(organizer);
  const scheduled = { ...ctx, session: { ...ctx.session, schedule: { definition: "weekly" } } };
  expect(await dynamicEvaluate(cms)(scheduled)).toBe(wireNull);
  expect(await dynamicEvaluate(discord)(scheduled)).toBe(wireNull);
  const publicRead = await dynamicEvaluate(cms)(ctx);
  const restrictedRead = await dynamicEvaluate(discord)(ctx);
  const check = publicRead && "approval" in publicRead && publicRead.approval;
  const checkPrivate = restrictedRead && "approval" in restrictedRead && restrictedRead.approval;
  if (!(check instanceof Function && checkPrivate instanceof Function))
    return panic("Missing MCP gate");
  const call = callback("cms__findEvents");
  expect(await check(call)).toBe("approved");
  expect(await check({ ...call, toolInput: { locale: "all" } })).toBe("denied");
  expect(await check({ ...call, toolName: "cms__updateEvents" })).toBe("denied");
  expect(await check({ ...call, abortSignal: AbortSignal.abort() })).toBe("denied");
  expect(await checkPrivate(callback("discord__list_events"))).toBe("denied");
  configure({ capabilities: [] });
  expect(await check(call)).toBe("denied");
  configure();
  delete process.env.CMS_MCP_TOKEN;
  expect(await check(call)).toBe("denied");
});

test("CMS can only find the next published event, and raw Discord events remain restricted", async () => {
  process.env.ORGANIZER_CHANNEL_IDS = "";
  const current = discordAuth({ ...pilot, organizer: false });
  const ctx = context(current);
  const available = await dynamicEvaluate(cms)(ctx);
  expect(available).toMatchObject({
    tools: { allow: ["findEvents"] },
    toolCall: {
      providedArguments: {
        id: "",
        draft: false,
        limit: 1,
        where: JSON.stringify({
          published: { equals: true },
          eventType: { equals: "hack-night" },
          start: { greater_than: ctx.now.toISOString() },
        }),
      },
    },
  });
  expect(await dynamicEvaluate(discord)(ctx)).toBe(wireNull);
  process.env.ORGANIZER_CHANNEL_IDS = parent;
  expect(await dynamicEvaluate(discord)(context(organizer))).toMatchObject({
    tools: { allow: ["list_events"] },
    toolCall: { providedArguments: { guild_id: guildId, with_user_count: false } },
  });
  process.env.CMS_MCP_TOKEN = "";
  expect(await dynamicEvaluate(cms)(ctx)).toBe(wireNull);
});

test("private fields and provider errors cannot enter the public CMS projection", () => {
  const event = {
    name: "Hack Night",
    eventType: "hack-night",
    slug: "7.1",
    published: true,
    start: "2027-01-15T23:00:00.000Z",
  } as const;
  const output =
    'Collection: "events"\nTotal: 1 documents\nPage: 1 of 1\n\n```json\n' +
    JSON.stringify({ ...event, private: "secret" }) +
    "\n```";
  expect(publicEvent(output)).toEqual({ type: "json", value: event });
  for (const invalid of [
    "Error: private",
    "{}",
    { ...event, published: false },
    { ...event, eventType: "workshop" },
  ])
    expect(publicEvent(invalid).type).toBe("error-text");
});

test("Discord event comparison excludes voice, unrelated events, hidden fields and other guilds", () => {
  const event = {
    id: other,
    guild_id: guildId,
    channel_id: wireNull,
    entity_type: 3,
    status: 1,
    name: "Hack Night 7.13",
    scheduled_start_time: "2027-01-16T00:00:00+00:00",
    scheduled_end_time: "2027-01-16T04:00:00+00:00",
    entity_metadata: { location: "Town Hall" },
  } as const;
  const listings = [
    { ...event, description: "private" },
    { ...event, name: "Project meeting" },
    { ...event, entity_type: 2, channel_id: parent },
    { ...event, status: 4 },
  ];
  expect(hackNights({ events: listings })).toEqual({ type: "json", value: { events: [event] } });
  expect(hackNights({ events: [{ ...event, guild_id: other }] }).type).toBe("error-text");
});
