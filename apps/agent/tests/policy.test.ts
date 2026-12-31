/** @fileoverview Exercise Eve discovery and fresh Discord permissions without a real guild or provider. */

import { expect, spyOn, test } from "bun:test";

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { panic } from "better-result";
import type { DynamicContext } from "eve/connections";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView } from "eve/events";

import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import cms, { publicEvent } from "../agent/connections/cms.ts";
import hunter from "../agent/connections/hunter.ts";
import { requestStop } from "../agent/lib/interactions.ts";
import { operationFacts } from "../agent/lib/providers/authorization.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { providerOutput } from "../agent/lib/providers/scope.ts";
import { resolveWorkspace, runWorkspaceCommand } from "../agent/lib/sandbox/workflow-service.ts";
import { settings } from "../gateway/settings.ts";
import {
  capabilities,
  adminAllowed,
  canDisclose,
  discordAuth,
  discordRead,
  guildId,
  hasCapability,
  organizerRole,
  recheckAudience,
  recheckCapability,
} from "../lib/access.ts";
import {
  capability,
  channelPolicy,
  effectiveCapabilities,
  decide,
  type ChannelPolicy,
} from "../lib/policy.ts";
import { wireNull } from "../lib/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();

const { parent, owner, thread } = pilot;
const other = "100000000000000008";
const policy: ChannelPolicy = {
  environment: "organizer",
  initiative: "assist",
  memory: "review",
  cooldownSeconds: 60,
  dailyBudget: 2,
};

function configure(overrides: Partial<ChannelPolicy> = {}) {
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({ [parent]: { ...policy, ...overrides } });
}

test("changing channel metadata never changes role grants", () => {
  const member = discordAuth({ ...pilot, organizer: false });
  const publicGrants: ReturnType<typeof capabilities> = [
    "public.read",
    "public.create",
    "history.search",
    "workspace.virtual",
    "workspace.native",
    "memory.propose",
  ];
  for (const environment of ["social", "help", "project", "organizer", "community"] as const) {
    configure({ environment });
    expect(capabilities(organizer)).toEqual(capability.options);
    expect(capabilities(member)).toEqual(publicGrants);
  }
  expect(channelPolicy(other).initiative).toBe("off");
});

test("invalid, unknown or unscoped pilot settings fail closed", () => {
  const env = {
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_BOT_TOKEN: "fake",
    DISCORD_CHANNEL_IDS: parent,
    EVE_SERVICE_URL: "https://example.org",
    AGENT_INGRESS_SECRET: "s".repeat(32),
    REDIS_URL: "redis://127.0.0.1",
    WACK_CHANNEL_POLICY: JSON.stringify({ [parent]: policy }),
  };
  expect(settings.safeParse(env).data?.WACK_CHANNEL_POLICY?.[parent]).toEqual(policy);
  for (const raw of [
    "invalid",
    "[]",
    JSON.stringify({ notAnId: policy }),
    ...[{ dailyBudget: -1 }, { cooldownSeconds: 1.5 }, { write: true }, { initiative: "auto" }].map(
      (override) => JSON.stringify({ [parent]: { ...policy, ...override } }),
    ),
  ]) {
    process.env.WACK_CHANNEL_POLICY = raw;
    expect(settings.safeParse({ ...env, WACK_CHANNEL_POLICY: raw }).success).toBe(false);
    expect(capabilities(organizer)).toEqual([]);
  }
});

test("workflow, provider, routine and personal limits survive room changes", () => {
  const base = {
    organizer: true,
    workflow: capability.options,
    provider: capability.options,
  };
  const principal = { kind: "member" as const, userId: owner };
  expect(effectiveCapabilities({ ...base, principal, workflow: ["public.read"] })).toEqual([
    "public.read",
  ]);
  expect(effectiveCapabilities({ ...base, principal, provider: ["organization.write"] })).toEqual([
    "organization.write",
  ]);
  expect(
    effectiveCapabilities({ ...base, principal: { ...principal, userId: "invalid" } }),
  ).toEqual([]);
  const routine = { kind: "routine" as const, routineId: "job", occurrenceId: "one" };
  expect(effectiveCapabilities({ ...base, principal: routine })).toEqual([
    "public.read",
    "public.create",
  ]);
  expect(
    effectiveCapabilities({
      ...base,
      principal: { ...routine, occurrenceId: "" },
    }),
  ).toEqual([]);
  expect(decide("admin", "personal", "read", false)).toBe("deny");
  expect(decide("organizer", "admin")).toBe("deny");
  expect(decide("admin", "admin", "membership")).toBe("ask_second_admin");
  expect(decide("organizer", "team", "dns")).toBe("deny");
  expect(decide("admin", "team", "dns")).toBe("ask_requester");
  expect(decide("organizer", "team", "blast")).toBe("ask_second_organizer");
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

test("an organizer can stop another requester's exact live turn without taking ownership", async () => {
  const { records, read } = discordFixture();
  const op = {
    ...pilot,
    action: "stop" as const,
    source: "100000000000000007",
    owner: other,
    actor: owner,
    session: "session",
    turn: "transcription",
    organizer: false,
  };
  const live = { status: "running" as const, turnId: op.turn, metadata: { source: op.source } };
  const cancelled: unknown[] = [];
  const session = {
    id: op.session,
    cancel: async (input: unknown) => {
      cancelled.push(input);
      return {
        deliveryId: "stop",
        sessionId: op.session,
        stream: () => panic("Unexpected stream"),
        result: () => panic("Unexpected result"),
      };
    },
  };
  expect(await requestStop(session, { ...live, turnId: "next" }, op, read)).toBe("rejected");
  expect(await requestStop(session, { ...live, metadata: { source: "earlier" } }, op, read)).toBe(
    "rejected",
  );
  expect(await requestStop(session, live, { ...op, session: "elsewhere" }, read)).toBe("rejected");
  expect(await requestStop(session, live, { ...op, thread: parent }, read)).toBe("rejected");
  expect(cancelled).toEqual([]);
  expect(await requestStop(session, live, op, read)).toBe("cancellation-requested");
  expect(cancelled).toEqual([{ turnId: op.turn }]);
  records.set(userPath, { user: { id: owner }, roles: [] });
  records.set(parentPath, { ...parentRoom, permission_overwrites: [] });
  expect(await requestStop(session, live, op, read)).toBe("rejected");
  expect(await requestStop(session, live, { ...op, actor: other }, read)).toBe(
    "cancellation-requested",
  );
  expect(cancelled).toHaveLength(2);
});

test("review requires a current team principal", async () => {
  const { read } = discordFixture();
  expect(
    await recheckCapability(discordAuth({ ...pilot, organizer: false }), "memory.review", read),
  ).toBe(false);
  expect(await recheckCapability(organizer, "memory.review", read)).toBe(true);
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
      process.env.DISCORD_CHANNEL_IDS = other;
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

function callback(toolName: string, ctx = context(organizer)) {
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
  const ctx = context(discordAuth({ ...pilot, organizer: false }));
  configure();
  const scheduled = { ...ctx, session: { ...ctx.session, schedule: { definition: "weekly" } } };
  expect(await dynamicEvaluate(cms)(scheduled)).toBe(wireNull);
  const publicRead = await dynamicEvaluate(cms)(ctx);
  const check = publicRead && "approval" in publicRead && publicRead.approval;
  if (!(check instanceof Function)) return panic("Missing MCP gate");
  const call = callback("cms__findEvents", ctx);
  expect(await check(call)).toBe("approved");
  expect(await check({ ...call, toolInput: { locale: "all" } })).toBe("denied");
  expect(await check({ ...call, toolName: "cms__updateEvents" })).toBe("denied");
  expect(await check({ ...call, abortSignal: AbortSignal.abort() })).toBe("denied");
  configure();
  expect(await check(call)).toBe("approved");
  configure();
  delete process.env.CMS_MCP_TOKEN;
  expect(await check(call)).toBe("denied");
});

test("CMS can only find the next published event", async () => {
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

test("MCP reads keep document headings and usage data while filtering secrets and errors", () => {
  const read = (data: unknown) =>
    providerOutput({ domain: "github", name: "get_file_contents" }, data);
  for (const text of ["# Error handling", "Failed builds by day", "Error handling notes"])
    expect(read(text).unwrapOr("")).toBe(text);
  for (const failure of [
    { error: "private" },
    { isError: true },
    { success: false },
    { ok: false },
  ])
    expect(read(failure).isErr()).toBe(true);
  const metadata = { hash: "revision", sessions: ["Workshop"], tokenCount: 32, total_tokens: 100 };
  const credentials = { access_token: "secret", password: 1234 };
  expect(read({ ...metadata, ...credentials }).unwrapOr({})).toEqual({
    ...metadata,
    access_token: "[REDACTED]",
    password: "[REDACTED]",
  });
  expect(providerOutput({ domain: "cms", name: "findUsers" }, metadata).unwrapOr({})).toMatchObject(
    {
      hash: "[REDACTED]",
      sessions: "[REDACTED]",
    },
  );
});

test("organizers have the same evidence and write permissions in public until revoked", async () => {
  const { records, read } = discordFixture();
  records.set(parentPath, { ...parentRoom, permission_overwrites: [] });
  const current = discordAuth(pilot);
  expect(await recheckCapability(current, "organization.read", read)).toBe(true);
  expect(canDisclose(current, "organizers")).toBe(true);
  expect(canDisclose(current, "public")).toBe(true);
  expect(hasCapability(current, "organization.write")).toBe(true);
  const member = discordAuth({ ...pilot, organizer: false });
  expect(canDisclose(member, "organizers")).toBe(false);
  expect(await recheckAudience(current, read)).toBe(true);
  records.set(userPath, { user: { id: owner }, roles: [] });
  expect(await recheckCapability(current, "organization.read", read)).toBe(false);
  expect(await recheckAudience(current, read)).toBe(false);
});

test("an administrator retains team access in public and loses membership authority immediately on downgrade", async () => {
  const { records, read } = discordFixture();
  records.set(parentPath, { ...parentRoom, permission_overwrites: [] });
  records.set(rolesPath, [
    { id: guildId, permissions: "1024" },
    { id: organizerRole, permissions: "0" },
    { id: DISCORD_IDS.roles.ADMIN, permissions: "8" },
  ]);
  records.set(userPath, { user: { id: owner }, roles: [DISCORD_IDS.roles.ADMIN] });
  expect(await recheckCapability(organizer, "organization.write", read)).toBe(true);
  expect(await adminAllowed(owner, read)).toBe(true);
  records.set(userPath, { user: { id: owner }, roles: [organizerRole] });
  expect(await adminAllowed(owner, read)).toBe(false);
  expect(await recheckCapability(organizer, "organization.write", read)).toBe(true);
});

test("native Hunter research needs no card and returns nested contact data", async () => {
  configure();
  process.env.DISCORD_BOT_TOKEN = "fixture";
  const { records } = discordFixture();
  using cleanup = new DisposableStack();
  const fetchFixture = async (url: Parameters<typeof fetch>[0]) => {
    const target = url instanceof Request ? url.url : url.toString();
    return Response.json(records.get(target.replace("https://discord.com/api/v10", "")) ?? {});
  };
  const read = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fetchFixture, { preconnect: fetch.preconnect }),
  );
  cleanup.defer(() => read.mockRestore());
  const connection = await dynamicEvaluate(hunter)(context(organizer));
  const hooks = connection && "approval" in connection && connection.approval;
  if (
    !hooks ||
    hooks instanceof Function ||
    !("request" in hooks) ||
    !(hooks.request instanceof Function)
  )
    return panic("Missing Hunter hooks");
  for (const name of ["Email-Finder", "Domain-Search", "Email-Verifier", "Email-Count"]) {
    const call = callback("hunter__" + name);
    const session = {
      ...call.session,
      turn: { ...call.session.turn, metadata: { source: thread } },
    };
    const toolInput = { domain: "example.com", save_leads: false, confirmed_credit_use: true };
    expect(await hooks.request({ ...call, session, toolInput })).toBe("approved");
    const data = { data: { email: "contact@example.com" }, credits: 1 };
    expect(providerOutput({ domain: "hunter", name }, data).unwrapOr({})).toEqual(data);
  }
  const op = remote.get("hunter__Domain-Search");
  if (!op) return panic("Missing Hunter tool");
  expect(operationFacts(op, { save_leads: true }).effect).toBe("blast");
  expect(operationFacts(op, { save_leads: true, limit: 1 }).effect).toBe("edit");
  expect(operationFacts(op, { save_leads: true, limit: 100 }).effect).toBe("blast");
});

test("review follows the actual edit, destructive action or communication", () => {
  for (const [name, input, effect] of [
    ["discord__unpin_message", {}, "edit"],
    ["notion__API-move-page", {}, "edit"],
    ["github__label_write", { method: "update" }, "edit"],
    ["github__label_write", { method: "delete" }, "destructive"],
    ["resend__send-broadcast", {}, "communication"],
  ] as const) {
    const op = remote.get(name);
    if (!op) return panic("Unknown operation");
    expect(operationFacts(op, input).effect).toBe(effect);
  }
});
