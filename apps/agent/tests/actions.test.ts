/** @fileoverview Real libSQL reservations, concurrent Discord decisions, and failures at each provider boundary. */

import { afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { panic, Result } from "better-result";
import { emptySessionView, foldEvents, type Fact } from "eve/events";

import {
  editRequest,
  operationFacts,
  operationRequest,
} from "../agent/lib/providers/authorization.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { reconcileTurn } from "../agent/lib/providers/reconcile.ts";
import { providerReview, reviewPayload } from "../agent/lib/providers/review.ts";
import { validScope } from "../agent/lib/providers/scope.ts";
import { actionId, ActionStore, type ActionRequest, type ActionRule } from "../lib/actions.ts";
import { approvalLifetimeMs } from "../lib/approvals.ts";
import { decide } from "../lib/policy.ts";
import { wireNull } from "../lib/wire.ts";

const principalId = "100000000000000001";
const other = "100000000000000002";
const allow = async () => true;
const input: ActionRequest = {
  principalId,
  sessionId: "session",
  turnId: "turn",
  callId: "call",
  interactionId: "interaction",
  provider: "memory",
  tool: "review_memory",
  destination: "100000000000000003",
  revision: 1,
  risk: "write",
  args: { secret: "do not retain", nested: [{ a: 1, b: 2 }, 3] },
  expiresAt: 60_000,
};
const id = actionId(input);
const receipt = { status: "confirmed", providerReceipt: "external-123" } as const;
const clients: Client[] = [];
const paths: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const path of paths.splice(0))
    value(await Result.tryPromise(() => rm(path, { recursive: true, force: true })));
});

function open(url: string) {
  const client = createClient({ url });
  clients.push(client);
  return client;
}

function value<T, E>(result: Result<T, E>): T {
  if (Result.isError(result)) return panic("Unexpected action state", result.error);
  return result.value;
}

async function fixture(options?: { url?: string; rules?: readonly ActionRule[] }) {
  const client = open(options?.url ?? "file::memory:");
  await client.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../../migrations/0004_operations.sql")).text(),
  );
  const clock = { now: 1000 };
  const time = () => clock.now;
  const store = new ActionStore(client, time, options?.rules);
  return { client, clock, store, time };
}

async function authorize(store: ActionStore) {
  expect(value(await store.propose(input, allow)).status).toBe("pending");
  expect(value(await store.decide(input, principalId, true, allow)).status).toBe("authorized");
}

test("reserve canonical arguments once, without persisting payloads", async () => {
  const { store, client, clock } = await fixture();
  const first = value(await store.propose(input, allow));
  clock.now++;
  const reordered = { ...input, args: { nested: [{ b: 2, a: 1 }, 3], secret: "do not retain" } };
  expect(value(await store.propose(reordered, allow))).toEqual(first);
  const contents = await client.execute("SELECT * FROM action_records");
  expect(contents.rows).toHaveLength(1);
  expect(JSON.stringify(contents.rows)).not.toContain("do not retain");
  expect(first.id).toMatch(/^[a-f0-9]{64}$/u);
  expect(first.argumentHash).not.toEqual(first.id);
  expect(first.fingerprint).not.toEqual(first.argumentHash);
  const secondCall = { ...input, callId: "another-call" };
  expect(Result.isError(await store.propose(secondCall, allow))).toBe(true);
  expect(value(await store.read(id))).toEqual(first);
});

const edits: Partial<ActionRequest>[] = [
  { args: { secret: "changed", nested: [{ a: 1, b: 2 }, 3] } },
  { args: { secret: "do not retain", nested: [3, { a: 1, b: 2 }] } },
  { principalId: other },
  { revision: 2 },
  { expiresAt: 61_000 },
  { interactionId: "changed" },
  { destination: other },
  { provider: "another-provider" },
  { tool: "another-tool" },
  { risk: "high-impact" },
];

test.each(edits)("approval does not survive a changed binding %j", async (edit) => {
  const { store } = await fixture();
  await authorize(store);
  const send = mock(async () => receipt);
  expect(await store.dispatch({ ...input, ...edit }, allow, send)).toMatchObject({
    error: { reason: "conflict" },
  });
  expect(value(await store.dispatch(input, allow, send)).status).toBe("invalidated");
  expect(send).not.toHaveBeenCalled();
});

test("unknown or misclassified methods cannot promote themselves", async () => {
  const { store } = await fixture();
  const altered = { ...input, tool: "send_everyone" };
  expect(value(await store.propose(altered, allow)).status).toBe("denied");
  expect(value(await store.dispatch(altered, allow, async () => receipt)).status).toBe("denied");
  const malformed = { ...input, expiresAt: 1_000_000 };
  expect(await store.propose(malformed, allow)).toMatchObject({ error: { reason: "invalid" } });
});

test("a peer cannot answer, and only the winning decision can be retried", async () => {
  const { store } = await fixture();
  value(await store.propose(input, allow));
  expect(await store.decide(input, other, true, allow)).toMatchObject({
    error: { reason: "forbidden" },
  });
  expect(value(await store.read(input)).status).toBe("pending");
  const results = await Promise.all([
    store.decide(input, principalId, true, allow),
    store.decide(input, principalId, false, allow),
  ]);
  expect(results.filter(Result.isOk)).toHaveLength(1);
  const existing = value(await store.read(id));
  const accepted = existing.status === "authorized";
  expect(value(await store.decide(input, principalId, accepted, allow))).toEqual(existing);
  expect(await store.decide(input, principalId, !accepted, allow)).toMatchObject({
    error: { reason: "conflict" },
  });
});

test.each([principalId, other, "none"])(
  "second-party approval requires both roles through dispatch (%s revoked)",
  async (revoked) => {
    const sensitive = {
      ...input,
      provider: "test",
      tool: "sensitive",
      risk: "high-impact",
    } as const;
    const { store } = await fixture({ rules: [sensitive] });
    value(await store.propose(sensitive, allow));
    expect(await store.decide(sensitive, principalId, true, allow)).toMatchObject({
      error: { reason: "forbidden" },
    });
    expect(await store.decide(sensitive, other, true, async () => false)).toMatchObject({
      error: { reason: "forbidden" },
    });
    expect(value(await store.decide(sensitive, other, true, allow)).approverId).toBe(other);
    const send = mock(async () => receipt);
    const response = await store.dispatch(sensitive, async (actor) => actor !== revoked, send);
    expect(value(response).status).toBe(revoked === "none" ? "confirmed" : "invalidated");
    expect(send).toHaveBeenCalledTimes(Number(revoked === "none"));
  },
);

test("expiry and cancellation during access checks fence late workers", async () => {
  const { store, clock } = await fixture();
  value(await store.propose(input, allow));
  expect(
    value(
      await store.decide(input, principalId, true, async () => {
        clock.now = input.expiresAt;
        return true;
      }),
    ).status,
  ).toBe("expired");
  const another = await fixture();
  await authorize(another.store);
  const send = mock(async () => receipt);
  const response = await another.store.dispatch(
    input,
    async () => {
      value(await another.store.invalidate(id));
      return true;
    },
    send,
  );
  expect(value(response).status).toBe("invalidated");
  expect(send).not.toHaveBeenCalled();
});

test("concurrent workers and a cold restart see one committed receipt", async () => {
  const directory = value(await Result.tryPromise(() => mkdtemp(join(tmpdir(), "wack-actions-"))));
  paths.push(directory);
  const url = "file:" + join(directory, "actions.db");
  const { store, time, client } = await fixture({ url });
  const peer = open(url);
  const second = new ActionStore(peer, time);
  await authorize(store);
  const send = mock(async (key: string) => {
    expect(key).toBe(id);
    return receipt;
  });
  const outcomes = await Promise.all([
    store.dispatch(input, allow, send),
    second.dispatch(input, allow, send),
  ]);
  expect(outcomes.map(value).map((record) => record.status)).toContain("confirmed");
  client.close();
  peer.close();
  const restarted = new ActionStore(open(url), time);
  expect(value(await restarted.dispatch(input, allow, send))).toMatchObject(receipt);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a lost claim acknowledgement requires reconciliation, even before the first provider call", async () => {
  const { client, store, time, clock } = await fixture();
  await authorize(store);
  const interrupted = new ActionStore(
    {
      execute: async (statement) => {
        const result = await client.execute(statement);
        if (result.rowsAffected === 1) return client.execute("SELECT * FROM disconnected");
        return result;
      },
    },
    time,
  );
  const send = mock(async () => receipt);
  expect(await interrupted.dispatch(input, allow, send)).toMatchObject({
    error: { reason: "unavailable" },
  });
  expect(value(await store.dispatch(input, allow, send)).status).toBe("executing");
  expect(value(await store.invalidate(id)).status).toBe("executing");
  expect(value(await store.recover())).toBe(0);
  clock.now += approvalLifetimeMs;
  expect(value(await store.recover())).toBe(1);
  expect(value(await store.dispatch(input, allow, send)).status).toBe("unknown");
  expect(value(await store.reconcile(id, { status: "failed" })).status).toBe("failed");
  expect(value(await store.dispatch(input, allow, send)).status).toBe("failed");
  expect(send).not.toHaveBeenCalled();
});

test("a failed receipt transaction after dispatch cannot repeat an external write", async () => {
  const { client, store } = await fixture();
  await authorize(store);
  await client.execute(`CREATE TRIGGER fail_save BEFORE UPDATE ON action_records
    WHEN NEW.status = 'confirmed' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  const send = mock(async () => receipt);
  expect(value(await store.dispatch(input, allow, send)).status).toBe("unknown");
  await client.execute("DROP TRIGGER fail_save");
  expect(value(await store.dispatch(input, allow, send)).status).toBe("unknown");
  expect(value(await store.reconcile(id, receipt))).toMatchObject(receipt);
  expect(value(await store.reconcile(id, { status: "failed" }))).toMatchObject(receipt);
  expect(value(await store.dispatch(input, allow, send))).toMatchObject(receipt);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a lost acknowledgement after settlement returns the durable receipt", async () => {
  const { client, store, time } = await fixture();
  await authorize(store);
  let committed = false;
  const interrupted = new ActionStore(
    {
      execute: async (statement) => {
        const result = await client.execute(statement);
        if (committed && result.rowsAffected === 1)
          return client.execute("SELECT * FROM disconnected");
        return result;
      },
    },
    time,
  );
  const send = mock(async () => {
    committed = true;
    return receipt;
  });
  expect(value(await interrupted.dispatch(input, allow, send))).toMatchObject(receipt);
  expect(value(await store.dispatch(input, allow, send))).toMatchObject(receipt);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a provider timeout or an unverified response cannot prove success", async () => {
  const { client, store } = await fixture();
  await authorize(store);
  const timeout = mock(async () => {
    await client.execute("SELECT * FROM timed_out");
    return receipt;
  });
  expect(value(await store.dispatch(input, allow, timeout)).status).toBe("unknown");
  expect(value(await store.dispatch(input, allow, timeout)).status).toBe("unknown");
  expect(timeout).toHaveBeenCalledTimes(1);
  const another = await fixture();
  await authorize(another.store);
  const response = await another.store.dispatch(input, allow, async () => ({
    ...receipt,
    providerReceipt: "token secret",
  }));
  expect(value(response).status).toBe("unknown");
  expect(JSON.stringify(response)).not.toContain("secret");
});

test("stopping a turn invalidates both pending and accepted calls in that turn only", async () => {
  const { store } = await fixture();
  await authorize(store);
  const pending = { ...input, callId: "next", interactionId: "new" };
  const later = { ...input, turnId: "next", interactionId: "later" };
  value(await store.propose(pending, allow));
  value(await store.propose(later, allow));
  expect(value(await store.invalidateTurn(input.sessionId, input.turnId))).toBe(2);
  expect(value(await store.read(id)).status).toBe("invalidated");
  expect(value(await store.read(pending)).status).toBe("invalidated");
  expect(value(await store.read(later)).status).toBe("pending");
});

test("policy or role loss after proposal cannot resurrect a stale action", async () => {
  const { store, client, time } = await fixture();
  await authorize(store);
  const updated = new ActionStore(client, time, []);
  const send = mock(async () => receipt);
  expect(value(await updated.dispatch(input, allow, send)).status).toBe("invalidated");
  expect(value(await store.propose(input, allow)).status).toBe("invalidated");
  expect(send).not.toHaveBeenCalled();
  const next = { ...input, turnId: "later", interactionId: "later" };
  value(await store.propose(next, allow));
  expect(value(await store.decide(next, principalId, true, async () => false)).status).toBe(
    "invalidated",
  );
});

test("corrupted durable approval coordinates cannot authorize a provider", async () => {
  const { store, client } = await fixture();
  await authorize(store);
  await client.execute("UPDATE action_records SET destination='another'");
  const send = mock(async () => receipt);
  expect(await store.dispatch(input, allow, send)).toMatchObject({ error: { reason: "invalid" } });
  expect(send).not.toHaveBeenCalled();
});

test("argument binding preserves provider keys that object decoders can discard", async () => {
  const { store } = await fixture();
  const request = { ...input, args: { ordinary: "value" } };
  value(await store.propose(request, allow));
  value(await store.decide(request, principalId, true, allow));
  const changed = { ...request, args: { ...request.args, ["__proto__"]: "different" } };
  const send = mock(async () => receipt);
  expect(await store.dispatch(changed, allow, send)).toMatchObject({
    error: { reason: "conflict" },
  });
  expect(send).not.toHaveBeenCalled();
});

test("a new tool call cannot bypass an unknown identical write, even after approval", async () => {
  const { store } = await fixture();
  const first = {
    ...input,
    provider: "discord",
    tool: "organizer_action",
    risk: "communication",
    args: { kind: "announce", content: "Do not repeat" },
  } as const;
  const second = {
    ...first,
    callId: "fresh-call",
    turnId: "replacement",
    interactionId: "new-button",
  };
  for (const item of [first, second]) {
    value(await store.propose(item, allow));
    value(await store.decide(item, principalId, true, allow));
  }
  expect(
    value(await store.dispatch(first, allow, async () => ({ status: "unknown" }))).status,
  ).toBe("unknown");
  const send = mock(async () => receipt);
  expect(value(await store.dispatch(second, allow, send)).status).toBe("invalidated");
  expect(send).not.toHaveBeenCalled();
  expect(value(await store.reconcile(actionId(first), receipt))).toMatchObject(receipt);
  expect(value(await store.dispatch(second, allow, send)).status).toBe("invalidated");
  expect(send).not.toHaveBeenCalled();
});

test("recovery can settle only the approved CMS send, with no second dispatch", async () => {
  const { store } = await fixture();
  const name = "cms__updateEvents";
  const op = remote.get(name);
  if (!op) return panic("Missing CMS connection");
  const { sessionId, turnId, callId, interactionId, expiresAt, destination } = input;
  const scope = {
    session: sessionId,
    organizer: true,
    owner: principalId,
    parent: destination,
    thread: destination,
    source: other,
  };
  const args = { id: "123", send: true };
  const request = operationRequest(op, scope, args, {
    sessionId,
    turnId,
    callId,
    interactionId,
    expiresAt,
  });
  expect(value(await store.propose(request, allow)).risk).toBe("communication");
  expect(Result.isError(await store.decide(request, other, true, allow))).toBe(true);
  expect(value(await store.decide(request, principalId, true, allow)).status).toBe("authorized");
  const run = mock(async () => ({ status: "unknown" as const }));
  expect(value(await store.dispatch(request, allow, run)).status).toBe("unknown");
  async function replay(target: string) {
    const facts: Fact[] = [
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId: "message" }, follows: wireNull },
      },
      {
        type: "call.requested",
        data: {
          callId,
          owner: { turnId },
          capability: { kind: "tool", name },
          input: { ...args, id: target },
        },
      },
      {
        type: "call.settled",
        data: { callId, outcome: "completed", output: { id: target, delivery: { sent: true } } },
      },
    ];
    const view = foldEvents(
      emptySessionView(),
      facts.map((item, line) => ({
        ...item,
        meta: { at: new Date(line).toISOString(), position: { line, index: 0 } },
      })),
    );
    await reconcileTurn(view, scope, turnId, store);
    return value(await store.read(request));
  }
  expect((await replay("124")).status).toBe("unknown");
  expect((await replay("123")).providerReceipt).toStartWith("cms:accepted:");
  expect(value(await store.dispatch(request, allow, run)).status).toBe("confirmed");
  expect(run).toHaveBeenCalledTimes(1);
});

const team = {
  owner: principalId,
  organizer: true,
  parent: input.destination,
  thread: input.destination,
  source: other,
};
test("a reversible edit has one policy claim and cannot authorize a send", async () => {
  const { store, clock } = await fixture();
  clock.now = Date.now() + 1000;
  const op = remote.get("linear__UpdateIssue");
  const mail = remote.get("resend__send-email");
  if (!op || !mail) return panic("Missing provider");
  const call = { sessionId: input.sessionId, turnId: input.turnId, callId: input.callId };
  const opts = { call, check: allow };
  const args = { id: "item", title: "New title" };
  const facts = operationFacts(op, args);
  expect(decide("organizer", facts.resource, facts.effect)).toBe("allow");
  expect(decide("member", facts.resource, facts.effect)).toBe("deny");
  expect((await editRequest(store, mail, team, args, opts)).isErr()).toBe(true);
  const edit = value(await editRequest(store, op, team, args, opts));
  expect(edit.interactionId).toStartWith("policy:");
  const run = mock(async () => receipt);
  expect(value(await store.dispatch(edit, allow, run)).status).toBe("confirmed");
  const replay = value(await editRequest(store, op, team, args, opts));
  expect(value(await store.dispatch(replay, allow, run)).status).toBe("confirmed");
  expect(run).toHaveBeenCalledTimes(1);
});

test("a single email and a bulk email show the whole draft before dispatch", async () => {
  const op = remote.get("resend__send-email");
  if (!op) return panic("Missing email tool");
  for (const many of [false, true]) {
    const { store } = await fixture();
    const body = {
      from: "team@example.com",
      to: ["one@example.org"],
      subject: "Workshop",
      text: "Join us on Friday.",
      bcc: many ? ["two@example.org"] : [],
    };
    const request = operationRequest(op, team, body, input);
    const preview = providerReview(op, body, many);
    for (const part of [body.from, ...body.to, ...body.bcc, body.text, body.subject])
      expect(preview).toContain(part);
    expect(request.risk).toBe("communication");
    expect(value(await store.propose(request, allow)).status).toBe("pending");
    const send = mock(async () => receipt);
    await store.dispatch(request, allow, send);
    expect(send).not.toHaveBeenCalled();
    expect((await store.decide(request, other, true, allow)).isErr()).toBe(true);
    expect(value(await store.decide(request, principalId, true, allow)).status).toBe("authorized");
    expect(value(await store.dispatch(request, allow, send)).status).toBe("confirmed");
    expect(send).toHaveBeenCalledTimes(1);
  }
});

test("a changed saved broadcast cannot inherit a draft approval", async () => {
  const { store } = await fixture();
  const op = remote.get("resend__send-broadcast");
  if (!op) return panic("Missing broadcast tool");
  using cleanup = new DisposableStack();
  const key = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "fixture";
  cleanup.defer(() => {
    if (key === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = key;
  });
  const id = crypto.randomUUID();
  const draft = {
    id,
    from: "team@example.com",
    subject: "Workshop",
    text: "Doors open at 8.",
    segment_id: "Members",
    status: "draft",
  };
  const read = async () => Response.json(draft);
  const load = async () => value(await reviewPayload(op, { broadcastId: id }, { read }));
  const snapshot = await load();
  const preview = providerReview(op, snapshot, true);
  for (const part of [draft.segment_id, draft.from, draft.subject, draft.text])
    expect(preview).toContain(part);
  const first = operationRequest(op, team, snapshot, input);
  expect(value(await store.propose(first, allow)).status).toBe("pending");
  expect(value(await store.decide(first, principalId, true, allow)).status).toBe("authorized");
  draft.status = "sent";
  expect((await reviewPayload(op, { broadcastId: id }, { read })).isErr()).toBe(true);
  expect(value(await reviewPayload(op, { broadcastId: id }, { read, recovery: true }))).toEqual(
    snapshot,
  );
  draft.status = "draft";
  draft.text = "Doors open at 10.";
  const changed = operationRequest(op, team, await load(), input);
  expect("reserved" in (await store.claim(changed, allow))).toBe(false);
  expect(value(await store.read(first)).status).toBe("invalidated");
});

test("CMS and Resend distinguish drafting from sending a complete message", async () => {
  const cms = remote.get("cms__updateEmails");
  const resend = remote.get("resend__create-broadcast");
  const send = remote.get("resend__send-email");
  if (!cms || !resend || !send) return panic("Missing mail tool");
  const signal = AbortSignal.timeout(1000);
  const args = { id: 1, event: 2, subject: "Workshop", body: "Friday", send: true };
  expect(operationFacts(cms, { ...args, send: false }).effect).toBe("edit");
  expect(operationFacts(cms, args).effect).toBe("communication");
  expect(await validScope(cms, args, team, signal)).toBe(true);
  expect(await validScope(cms, { id: 1, send: true }, team, signal)).toBe(false);
  const preview = providerReview(cms, args, true);
  for (const part of ["event subscribers", "Event · 2", args.subject, args.body])
    expect(preview).toContain(part);
  const draft = { segmentId: "members", subject: "Doors", html: "<p>Friday</p>" };
  expect(operationFacts(resend, draft).effect).toBe("edit");
  expect(operationFacts(resend, { ...draft, scheduledAt: "tomorrow" }).effect).toBe(
    "communication",
  );
  expect(
    await validScope(send, { to: ["one@example.org"], template: { id: "unseen" } }, team, signal),
  ).toBe(false);
});
