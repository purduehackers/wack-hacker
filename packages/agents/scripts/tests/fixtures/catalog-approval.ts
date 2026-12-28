/** @fileoverview Exercise Eve's root tools with real policy stores backed by local fixtures. */
import { mock, spyOn } from "bun:test";
import assert from "node:assert/strict";

import { AuditDecision } from "@repo/shared/db/enums";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import * as redis from "@repo/shared/redis";
import { panic, Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView } from "eve/events";
import type { ToolContext, ToolDefinition } from "eve/tools";
import type { ApprovalConfiguration } from "eve/tools/approval";
import { z } from "zod";

import { AuditStore } from "../../../agent/lib/policy/audit.ts";
import { MARKER } from "../../../agent/subagents/commit-overflow/lib/discord.ts";
import * as discord from "../../../agent/subagents/discord/lib/client.ts";
import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";

const owner = "1300000000000000002";
const outsider = "1300000000000000003";
const channel = "1300000000000000100";
const message = "1300000000000000005";
const writes: unknown[] = [];
const policies = new Map<string, string>();
let tokens = 0;

function unexpected(): never {
  return panic("Unexpected external operation");
}

const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"));
const audit = spyOn(AuditStore.prototype, "record").mockResolvedValue(Result.ok());

await mock.module("@repo/shared/redis", () => ({
  ...redis,
  getRedis: () => ({
    sismember: async () => 0,
    get: async (key: string) => (key.startsWith("budget:") ? tokens : policies.get(key)),
    set: async (key: string, value: unknown) => {
      if (key.startsWith("policy:approval:")) policies.set(key, JSON.stringify(value));
      else writes.push(value);
    },
  }),
}));

await mock.module("../../../agent/subagents/discord/lib/client.ts", () => ({
  ...discord,
  discordRest: () => ({
    get: async (route: string) => {
      if (route === Routes.channel(channel))
        return {
          id: channel,
          name: "Good",
          type: 11,
          guild_id: DISCORD_GUILD_ID,
          parent_id: DISCORD_IDS.channels.COMMIT_OVERFLOW,
          owner_id: owner,
        };
      if (route === Routes.channelMessage(channel, message))
        return {
          author: { id: owner },
          channel_id: channel,
          id: message,
          type: 0,
          content: "Post",
          timestamp: "2027-03-12T00:00:00.000Z",
        };
      if (route.includes("/members/")) return { roles: [] };
      return unexpected();
    },
    put: async (route: string) => writes.push(route),
  }),
}));

const catalog = await Result.tryPromise(() =>
  Promise.all([
    import("../../../agent/tools/integrations.ts"),
    import("../../../agent/hooks/catalog.ts"),
  ]),
);
if (Result.isError(catalog)) panic("Cannot load catalog", catalog.error);
const [{ default: tools }, { default: hook }] = catalog.value;
const evaluate = dynamicEvaluate(tools);

function member(principalId: string, memberRoles: readonly string[]) {
  return {
    authenticator: "discord",
    principalType: "user",
    principalId,
    attributes: { memberRoles, source: "chat", channelId: channel, guildId: DISCORD_GUILD_ID },
  } satisfies SessionAuthContext;
}

function context(current: SessionAuthContext, toolName: string): ToolContext {
  return {
    session: {
      id: "test",
      auth: { current, initiator: current, steeredBy: [] },
      turn: { id: "turn", sequence: 1 },
    },
    channel: { kind: "channel:discord", metadata: {} },
    messages: [],
    callId: "call",
    abortSignal: AbortSignal.timeout(10_000),
    toolName,
    getSandbox: unexpected,
    getToken: unexpected,
    requireAuth: unexpected,
    to: unexpected,
    emitData: unexpected,
  };
}

function hasCallbacks(value: unknown): value is Pick<ToolDefinition, "execute"> & {
  approval: Required<Pick<ApprovalConfiguration, "request" | "response">>;
} {
  return z
    .looseObject({
      execute: z.function(),
      approval: z.looseObject({ request: z.function(), response: z.function() }),
    })
    .safeParse(value).success;
}

function frame(ctx: ToolContext) {
  return {
    session: ctx.session,
    channel: ctx.channel,
    turn: wireNull,
    now: new Date(0),
    memo: unexpected,
    getSandbox: unexpected,
    view: emptySessionView(),
  };
}

async function resolve(ctx: ToolContext) {
  const definitions = await evaluate({
    ...frame(ctx),
    messages: async () => [],
    model: { id: "test" },
  });
  assert.ok(definitions);
  const tool = Object.entries(definitions).find(([name]) => name === ctx.toolName)?.[1];
  assert.ok(hasCallbacks(tool), ctx.toolName);
  return tool;
}

const forbidden = { error: { tag: "Forbidden" } };
const read = context(member(owner, []), "commit-overflow__get_project");
const project = await resolve(read);
assert.partialDeepStrictEqual(await project.execute({ member: owner }, read), {
  ok: false,
  error: {
    tag: "UpstreamError",
    message: "Commit Overflow returned 401: COMMIT_OVERFLOW_SECRET is not configured",
  },
});

const caller = context(member(owner, []), "commit-overflow__save_post");
const other = context(member(outsider, []), caller.toolName);
const save = await resolve(caller);
assert.equal(await save.approval.request(caller), "not-applicable");
assert.partialDeepStrictEqual(await save.execute({ message }, other), forbidden);
const unqualified = { ...caller, toolName: "save_post" };
assert.partialDeepStrictEqual(await save.approval.request(unqualified), { type: "denied" });
assert.partialDeepStrictEqual(await save.execute({ message }, unqualified), forbidden);
tokens = 250_000;
assert.partialDeepStrictEqual(await save.approval.request(caller), { type: "denied" });
assert.partialDeepStrictEqual(await save.execute({ message }, caller), forbidden);
assert.equal(writes.length, 0);
tokens = 0;
assert.partialDeepStrictEqual(await save.execute({ message }, caller), { status: "pending" });
assert.equal(writes.length, 2);
assert.partialDeepStrictEqual(writes[0], { by: owner, owner, thread: channel });
assert.equal(
  writes[1],
  Routes.channelMessageOwnReaction(channel, message, encodeURIComponent(MARKER)),
);

const admin = member(owner, [DISCORD_IDS.roles.ADMIN]);
const reviewer = member(outsider, [DISCORD_IDS.roles.ADMIN]);
const responder = {
  ...reviewer,
  attributes: {
    ...reviewer.attributes,
    approvalRequesterId: owner,
    approvalRequesterMemberRoles: admin.attributes.memberRoles,
  },
};
const request = context(admin, "discord__ban_member");
const initial = await resolve(request);
const input = { member_id: "1300000000000000004" };
const onRequest = hook.events["call.requested"];
assert.ok(onRequest);
await onRequest(
  {
    type: "call.requested",
    scope: { turnId: "turn" },
    data: {
      callId: request.callId,
      owner: { turnId: "turn" },
      capability: { kind: "tool", name: request.toolName },
      input: { ...input, reason: "sensitive moderation details" },
    },
  },
  {
    ...frame(request),
    agent: { name: "root" },
    position: { line: 1, index: 0 },
    occurrence: { idempotencyKey: "request", abortSignal: request.abortSignal },
    cancel: unexpected,
    end: unexpected,
    emitData: unexpected,
  },
);
const attempted = audit.mock.calls.at(-1)?.[0];
assert.equal(attempted?.decision, AuditDecision.Requested);
assert.deepEqual(attempted?.input, { redacted: true });

const policyKey = `policy:approval:${request.session.id}:${request.callId}`;
assert.equal(await initial.approval.request(request), "user-approval");
const receipt = policies.get(policyKey);
assert.ok(receipt);
assert.ok(receipt.includes(request.toolName));
// Resume through a new definition. The pending policy must survive in storage.
const ban = await resolve(request);
assert.notEqual(ban, initial);

async function respond(principal: SessionAuthContext, toolName = request.toolName) {
  return await ban.approval.response({
    session: { id: request.session.id, initiator: admin, turn: request.session.turn },
    auth: { getToken: unexpected, requireAuth: unexpected },
    request: { principal: admin, toolName, callId: request.callId, interactionId: "interaction" },
    response: { decision: "approve", principal },
  });
}

function approved(principal: SessionAuthContext, toolName = request.toolName) {
  return { ...request, toolName, approval: { responder: { ...principal, getToken: unexpected } } };
}

async function reject(principal: SessionAuthContext, toolName = request.toolName) {
  assert.partialDeepStrictEqual(await respond(principal, toolName), { status: "rejected" });
  assert.partialDeepStrictEqual(await ban.execute(input, approved(principal, toolName)), forbidden);
}

for (const name of ["ban_member", "vercel__ban_member", "eve__tool"]) await reject(responder, name);
await reject({ ...responder, principalId: owner });
await reject({ ...responder, attributes: { ...responder.attributes, memberRoles: [] } });
await reject({
  ...responder,
  attributes: { ...responder.attributes, approvalRequesterMemberRoles: [] },
});
assert.partialDeepStrictEqual(await ban.execute(input, request), forbidden);

assert.partialDeepStrictEqual(await respond(responder), { status: "allowed" });
policies.delete(policyKey);
await reject(responder);
policies.set(policyKey, receipt.replace(request.toolName, "ban_member"));
await reject(responder);
assert.equal(writes.length, 2);

policies.set(policyKey, receipt);
assert.partialDeepStrictEqual(await respond(responder), { status: "allowed" });
assert.partialDeepStrictEqual(await ban.execute(input, approved(responder)), { banned: true });
assert.equal(writes.length, 3);
assert.equal(writes.at(-1), Routes.guildBan(DISCORD_GUILD_ID, input.member_id));
assert.partialDeepStrictEqual(audit.mock.calls.at(-1)?.[0], {
  decision: AuditDecision.Executed,
  decidedBy: outsider,
  principal: { userId: owner },
});
assert.equal(network.mock.calls.length, 0);
console.log("catalog approvals verified");
