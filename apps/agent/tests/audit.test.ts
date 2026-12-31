/** @fileoverview Exercise private audit reads with real libSQL records and a mutable Discord fixture. */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import { dynamicEvaluate } from "../../../node_modules/eve/dist/src/dynamic/definition.js";
import audit, { auditTurn, queryAuditLog } from "../agent/tools/list_audit_log.ts";
import { auditCommand, control, status } from "../gateway/controls.ts";
import { discordAuth, guildId, organizerRole } from "../lib/access.ts";
import { actionId, ActionStore, type ActionRequest } from "../lib/actions.ts";
import { operation, response, wireNull } from "../lib/wire.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const { owner, parent, thread } = pilot;
const peer = "100000000000000009";
const auth = { current: organizer, initiator: organizer };
const session = { id: "thread-session", auth };
const allow = async () => true;
const error = { error: "I couldn't verify your action log." };
const source = "100000000000000010";
const speaker = { ...pilot, source: "100000000000000011" };
const task = { ...pilot, source, at: 1000 };
const question = "did you post it?";
const checked = { kind: "audit", source, effect: "announce" } as const;
const op = { ...pilot, source, actor: owner, action: "audit" } as const;
const exact = { sessionId: session.id, tasks: [{ turnId: "turn", metadata: { source } }] };
const rejected = { kind: "rejected" } as const;

async function fixture() {
  const db = createClient({ url: "file::memory:" });
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../../migrations/0004_operations.sql")).text(),
  );
  const member = { user: { id: owner }, roles: [organizerRole] };
  const room = {
    guild_id: guildId,
    type: 0,
    id: parent,
    permission_overwrites: [
      { id: guildId, type: 0, deny: "1024", allow: "0" },
      { id: organizerRole, type: 0, deny: "0", allow: "1024" },
    ],
  };
  const discord = new Map<string, unknown>([
    ["/users/@me", { id: bot, bot: true }],
    ["/guilds/" + guildId + "/members/" + owner, member],
    [
      "/guilds/" + guildId + "/roles",
      [
        { id: guildId, permissions: "0" },
        { id: organizerRole, permissions: "0" },
      ],
    ],
    ["/channels/" + parent, room],
    ["/channels/" + thread, { id: thread, parent_id: parent, guild_id: guildId, type: 11 }],
  ]);
  const clock = { at: 0 };
  const store = new ActionStore(db, () => clock.at);
  const read = async (path: string) => discord.get(path);
  return {
    db,
    room,
    member,
    store,
    read,
    query: (input: unknown) => queryAuditLog(session, input, AbortSignal.timeout(1000), db, read),
    async add(changes: Partial<ActionRequest> = {}) {
      clock.at += 1000;
      const request: ActionRequest = {
        sessionId: session.id,
        turnId: "turn",
        interactionId: "button" + clock.at,
        callId: "call" + clock.at,
        principalId: owner,
        provider: "memory",
        tool: "review_memory",
        risk: "write",
        destination: thread,
        revision: 1,
        expiresAt: clock.at + 30_000,
        args: { text: "secret" },
        ...changes,
      };
      expect(Result.isOk(await store.propose(request, allow))).toBe(true);
      return request;
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}

test("Eve binds receipts to the selected source, turn, actor and current authority", async () => {
  using box = await fixture();
  const signal = AbortSignal.timeout(2000);
  const query = () => auditTurn(op, exact, signal, box.db, box.read);
  const post = await box.add({
    provider: "discord",
    tool: "organizer_action",
    risk: "communication",
    destination: parent,
  });
  expect(await query()).toEqual(rejected);
  expect(Result.isOk(await box.store.decide(post, owner, true, allow))).toBe(true);
  expect(await query()).toEqual(rejected);
  expect(
    Result.isOk(
      await box.store.dispatch(post, allow, async () => ({
        status: "confirmed",
        providerReceipt: "discord:message:" + peer,
      })),
    ),
  ).toBe(true);
  await box.add({ turnId: "unrelated" });
  expect(await query()).toEqual(checked);
  expect(response.safeParse(checked).success).toBe(true);
  for (const target of [
    { ...exact, tasks: [...exact.tasks, ...exact.tasks] },
    { ...exact, tasks: [{ turnId: "unrelated", metadata: { source } }] },
    { ...exact, sessionId: "other" },
  ])
    expect(await auditTurn(op, target, signal, box.db, box.read)).toEqual(rejected);
  for (const change of [{ actor: peer }, { source: peer }, { organizer: false }])
    expect(await auditTurn({ ...op, ...change }, exact, signal, box.db, box.read)).toEqual(
      rejected,
    );
  await box.db.execute(
    "UPDATE action_records SET provider_receipt='receipt' WHERE status='confirmed'",
  );
  expect(await query()).toEqual(rejected);
  await box.db.execute(
    "UPDATE action_records SET provider_receipt='discord:message:" +
      peer +
      "' WHERE status='confirmed'",
  );
  expect(await query()).toEqual(checked);
  box.member.roles.length = 0;
  expect(await query()).toEqual(rejected);
  box.member.roles.push(organizerRole);
  await box.add();
  expect(await query()).toEqual(rejected);
});

for (const [risk, effect, text] of [
  ["write", "topic", "did you update the topic?"],
  ["high-impact", "grant", "did you grant the role?"],
] as const) {
  test("only the matching Discord " + effect + " receipt answers its question", async () => {
    using box = await fixture();
    const request = await box.add({
      provider: "discord",
      tool: "organizer_action",
      risk,
      destination: parent,
    });
    const approver = risk === "write" ? owner : peer;
    const confirmation = await box.store.decide(request, approver, true, allow);
    expect(Result.isOk(confirmation)).toBe(true);
    const providerReceipt =
      risk === "write"
        ? "discord:topic:" + parent + ":" + actionId(request)
        : "discord:grant:" + peer + ":" + source + ":" + actionId(request);
    const outcome = await box.store.dispatch(request, allow, async () => ({
      status: "confirmed",
      providerReceipt,
    }));
    expect(Result.isOk(outcome)).toBe(true);
    const receipt = await auditTurn(op, exact, AbortSignal.timeout(2000), box.db, box.read);
    if (receipt.kind !== "audit") return panic("Expected an audited effect");
    expect(receipt.effect).toBe(effect);
    expect(status(task, "requester", text, receipt)).toContain("Discord confirmed");
    expect(status(task, "requester", question, receipt)).toBe("I can't confirm that happened.");
  });
}

test("a confirmed schedule alone cannot establish that the post went out", async () => {
  using box = await fixture();
  const reminder = await box.add({
    provider: "reminders",
    tool: "reminder",
    risk: "communication",
    destination: parent,
  });
  expect(Result.isOk(await box.store.decide(reminder, owner, true, allow))).toBe(true);
  const outcome = await box.store.dispatch(reminder, allow, async () => ({
    status: "confirmed",
    providerReceipt: "discord:message:" + peer,
  }));
  expect(Result.isOk(outcome)).toBe(true);
  expect(await auditTurn(op, exact, AbortSignal.timeout(2000), box.db, box.read)).toEqual(rejected);
});

test("only the requester's private, unambiguous receipt question can trigger a confirmation", () => {
  expect(control(question)).toBe("other");
  expect(auditCommand(speaker, task, question)).toEqual(op);
  expect(operation.safeParse(op).success).toBe(true);
  expect(status(task, "requester", question, checked)).toContain("Discord confirmed");
  for (const other of [
    { ...speaker, owner: peer },
    { ...speaker, organizer: false },
    { ...speaker, thread: parent },
    { ...speaker, parent: peer },
  ])
    expect(auditCommand(other, task, question)).toBeUndefined();
  expect(auditCommand(speaker, task, question, peer)).toBeUndefined();
  expect(auditCommand(speaker, { ...task, replyId: peer }, question, peer)).toEqual(op);
  for (const text of [
    "did the email send?",
    "did you post that to all channels?",
    "did you post it and change the topic?",
  ]) {
    expect(auditCommand(speaker, task, text)).toBeUndefined();
    expect(status(task, "requester", text, checked)).not.toContain("Discord confirmed");
  }
  for (const text of ["did you grant the role?", "did you update the topic?"]) {
    expect(control(text)).toBe("other");
    expect(auditCommand(speaker, task, text)).toEqual(op);
    expect(status(task, "requester", text, checked)).not.toContain("Discord confirmed");
  }
  expect(status(task, "public", question, checked)).toBe("I can't confirm that happened.");
  expect(status(task, "requester", question, { ...checked, source: peer })).toBe(
    "I can't confirm that happened.",
  );
  expect(auditCommand(speaker, task, question)).toEqual(op);
});

test("the organizer sees their own receipts across channels and sessions", async () => {
  using box = await fixture();
  const note = await box.add();
  expect(Result.isOk(await box.store.decide(note, owner, false, allow))).toBe(true);
  const grant = await box.add({
    provider: "discord",
    tool: "organizer_action",
    destination: parent,
    risk: "high-impact",
  });
  expect(Result.isOk(await box.store.decide(grant, peer, true, allow))).toBe(true);
  expect(
    Result.isOk(
      await box.store.dispatch(grant, allow, async () => ({
        status: "confirmed",
        providerReceipt: "private-provider-id",
      })),
    ),
  ).toBe(true);
  const reminder = {
    provider: "reminders",
    tool: "reminder",
    destination: parent,
    risk: "communication",
  } as const;
  await box.add(reminder);
  await box.add({ ...reminder, sessionId: "another-session" });
  await box.add({ ...reminder, destination: thread });
  await box.add({ principalId: peer });
  await box.add({ destination: parent });
  const entries = [
    {
      tool: "review_memory",
      risk: "write",
      status: "pending",
      updatedAt: new Date(7000).toISOString(),
      decidedBy: "none",
    } as const,
    ...[5000, 4000].map(
      (time) =>
        ({
          tool: "reminder",
          risk: "communication",
          status: "pending",
          updatedAt: new Date(time).toISOString(),
          decidedBy: "none",
        }) as const,
    ),
    {
      tool: "reminder",
      risk: "communication",
      status: "pending",
      updatedAt: new Date(3000).toISOString(),
      decidedBy: "none",
    } as const,
    {
      tool: "organizer_action",
      risk: "high-impact",
      status: "confirmed",
      updatedAt: new Date(2000).toISOString(),
      decidedBy: "second organizer",
    } as const,
    {
      tool: "review_memory",
      risk: "write",
      status: "denied",
      updatedAt: new Date(1000).toISOString(),
      decidedBy: "requester",
    } as const,
  ];
  expect(await box.query({})).toEqual({ actions: entries });
  expect(await box.query({ limit: 1 })).toEqual({ actions: entries.slice(0, 1) });
  expect(await box.query({ tool_name: "organizer_action", decision: "confirmed" })).toEqual({
    actions: entries.slice(4, 5),
  });
  expect(await box.query({ decision: "unknown" })).toEqual({ actions: [] });
});

test("neither malicious filters nor a broken store supply audit data", async () => {
  using box = await fixture();
  await box.add();
  for (const invalid of [
    { user_id: peer },
    { destination: parent },
    { session_id: "another" },
    { decision: "executed" },
    { tool_name: "' OR 1=1 --" },
    { limit: 26 },
    { limit: 0 },
  ])
    expect(await box.query(invalid)).toEqual(error);
  await box.db.execute("UPDATE action_records SET updated_at=-1");
  expect(await box.query({})).toEqual(error);
  await box.db.execute("DROP TABLE action_records");
  expect(await box.query({})).toEqual(error);
});

test("a changed role or audience after the read suppresses the whole result", async () => {
  using box = await fixture();
  await box.add();
  let identityChecks = 0;
  const read = async (path: string) => {
    if (path === "/users/@me" && ++identityChecks === 2) box.member.roles.length = 0;
    return box.read(path);
  };
  expect(await queryAuditLog(session, {}, AbortSignal.timeout(1000), box.db, read)).toEqual(error);
  expect(identityChecks).toBe(2);
  box.member.roles.push(organizerRole);
  box.room.permission_overwrites.length = 0;
  expect(await box.query({})).toEqual(error);
});

test("a cancelled request or a new speaker cannot inherit the requester's log", async () => {
  using box = await fixture();
  const signal = AbortSignal.timeout(1000);
  const visitor = discordAuth({ ...pilot, organizer: false });
  const steered = { ...session, auth: { ...auth, steeredBy: [visitor] } };
  expect(await queryAuditLog(steered, {}, signal, box.db, box.read)).toEqual(error);
  expect(await queryAuditLog(session, {}, AbortSignal.abort(), box.db, box.read)).toEqual(error);
});

test("organizers can inspect their own audit history in the parent and thread", async () => {
  using cleanup = new DisposableStack();
  const ctx: DynamicContext = {
    session,
    view: emptySessionView(),
    model: { id: "test" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now: new Date(0),
    messages: async () => [],
    memo: async () => panic("Unexpected memo"),
    getSandbox: async () => panic("Unexpected sandbox"),
  };
  for (const key of ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"]) {
    const prior = process.env[key];
    cleanup.defer(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }
  process.env.TURSO_DATABASE_URL = "libsql://example.invalid";
  process.env.TURSO_AUTH_TOKEN = "fixture";
  process.env.DISCORD_BOT_TOKEN = "fixture";
  const evaluate = dynamicEvaluate(audit);
  expect(await evaluate(ctx)).toMatchObject({
    annotations: { readOnlyHint: true },
  });
  const root = discordAuth({ ...pilot, thread: parent });
  expect(
    await evaluate({ ...ctx, session: { ...session, auth: { current: root, initiator: root } } }),
  ).not.toBe(wireNull);
  for (const current of [discordAuth({ ...pilot, organizer: false }), wireNull])
    expect(
      await evaluate({ ...ctx, session: { ...session, auth: { current, initiator: current } } }),
    ).toBe(wireNull);
  delete process.env.TURSO_AUTH_TOKEN;
  expect(await evaluate(ctx)).toBe(wireNull);
});

test("policy edits do not appear as personal approval clicks", async () => {
  using box = await fixture();
  const base = await box.add();
  const edit = { ...base, tool: "integrations", provider: "integration", callId: "edit" };
  edit.interactionId = "policy:" + actionId(edit);
  expect((await box.store.edit(edit, allow)).isOk()).toBe(true);
  expect(await box.query({ tool_name: "integrations" })).toMatchObject({
    actions: [{ decidedBy: "policy", status: "authorized" }],
  });
});
