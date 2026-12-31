/** @fileoverview Replay a Discord review through Eve with a saved Resend draft and real local action records. */

import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView, foldEvents, type Fact } from "eve/events";
import type { Session } from "eve/sessions";

import { pendingApproval, respond } from "../agent/lib/interactions.ts";
import { connection } from "../agent/lib/providers/connection.ts";
import { reviewCard } from "../gateway/paint.ts";
import * as access from "../lib/access.ts";
import { ActionStore } from "../lib/actions.ts";
import * as storage from "../lib/database.ts";
import { wireNull } from "../lib/wire.ts";
import { organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const scope = { ...pilot, source: "100000000000000005" };
const turnId = "turn";
const interactionId = "review";
const callId = "send";
const name = "resend__send-broadcast";

function history(input: Record<string, string>) {
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: {
        turnId,
        cause: { deliveryId: scope.source },
        metadata: { source: scope.source },
        follows: wireNull,
      },
    },
    {
      type: "call.requested",
      data: {
        callId,
        owner: { turnId },
        capability: { kind: "tool", name },
        input,
      },
    },
    {
      type: "interaction.opened",
      data: {
        interactionId,
        subject: { callId },
        request: { kind: "approval", prompt: "Send broadcast?" },
      },
    },
  ];
  const at = new Date().toISOString();
  return facts.map((item, line) => ({ ...item, meta: { at, position: { line, index: 0 } } }));
}

function savedBroadcast(stack: DisposableStack, link: boolean) {
  const draft = {
    id: crypto.randomUUID(),
    status: "draft",
    from: "team@example.org",
    segment_id: crypto.randomUUID(),
    preview_text: wireNull,
    subject: "Hardware night",
    text: "Bring a breadboard.",
  };
  const toolInput = {
    broadcastId: link ? "https://resend.com/broadcasts/" + draft.id : draft.id,
    context: "internal",
    conversation_id: "private",
    scheduledAt: "Friday at 5 pm",
  };
  const events = history(toolInput);
  const view = foldEvents(emptySessionView(), events);
  const segment = { id: draft.segment_id, name: "Workshop subscribers" };
  const read = async (url: Parameters<typeof fetch>[0]) => {
    if (url === "https://api.resend.com/segments/" + draft.segment_id)
      return Response.json(segment);
    expect(url).toBe("https://api.resend.com/broadcasts/" + draft.id);
    return Response.json(draft);
  };
  const provider = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(read, { preconnect: fetch.preconnect }),
  );
  stack.defer(() => provider.mockRestore());
  return { draft, toolInput, events, view, segment, provider };
}

async function fixture(stack: DisposableStack, link = false) {
  const db = stack.adopt(createClient({ url: "file::memory:" }), (client) => client.close());
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../../migrations/0004_operations.sql")).text(),
  );
  const store = new ActionStore(db);
  const database = spyOn(storage, "database").mockReturnValue(db);
  stack.defer(() => database.mockRestore());
  const accessCheck = spyOn(access, "recheckCapability").mockResolvedValue(true);
  stack.defer(() => accessCheck.mockRestore());

  const { draft, toolInput, events, view, segment, provider } = savedBroadcast(stack, link);
  const replies: unknown[] = [];
  const keys = new Set<string>();
  let principal: SessionAuthContext | undefined;
  const session: Pick<Session, "id" | "respond" | "stream" | "cancel"> = {
    id: "review-session",
    async respond(answers, options) {
      expect(options.auth?.principalId).toBe(scope.owner);
      principal = options.auth ?? undefined;
      if (!options.idempotencyKey) return panic("Missing review key");
      keys.add(options.idempotencyKey);
      replies.push(answers);
      return {
        sessionId: this.id,
        deliveryId: "choice",
        stream: () => panic("Unexpected stream"),
        result: () => panic("Unexpected result"),
      };
    },
    stream: () => panic("Unexpected stream"),
    cancel: () => panic("Unexpected cancellation"),
  };
  const poll = () => pendingApproval(session, view, scope, events);
  const card = await poll();
  if (card === "unavailable" || card === "closed") return panic("Missing review", card);
  const click = async (decision: "approve" | "deny", actor = scope.owner) => {
    const reply = await respond(session, view, {
      ...scope,
      action: "respond",
      turn: turnId,
      session: session.id,
      id: card.id,
      actor,
      decision,
    });
    const body = await Result.tryPromise(async (): Promise<unknown> => reply.json());
    return body.unwrapOr("invalid");
  };
  const resume = async (decision: "approve" | "deny") => {
    const auth = { current: organizer, initiator: organizer };
    const client = connection(
      { session: { id: session.id, auth }, view, turn: wireNull },
      "resend",
      {
        url: "https://example.org",
        token: "fixture",
        description: "Resend fixture",
      },
    );
    const approval = client?.approval;
    if (!principal || !approval || approval instanceof Function || !approval.response)
      return panic("Missing approval callback");
    return approval.response({
      session: {
        id: session.id,
        initiator: organizer,
        turn: { id: turnId, sequence: 1, metadata: { source: scope.source } },
      },
      auth: {
        getToken: () => panic("Unexpected token lookup"),
        requireAuth: () => panic("Unexpected sign-in"),
      },
      request: { callId, interactionId, principal: organizer, toolName: name, toolInput },
      response: { principal, decision },
    });
  };
  return {
    poll,
    resume,
    card,
    draft,
    segment,
    click,
    provider,
    replies,
    keys,
    record: () => store.read(card.id),
  };
}

test.serial("a Resend dashboard link opens the full draft for its requester", async () => {
  using stack = new DisposableStack();
  const box = await fixture(stack, true);
  const displayed = JSON.stringify(reviewCard(box.card).components);
  for (const text of [
    box.draft.subject,
    box.draft.segment_id,
    box.draft.text,
    box.segment.name,
    "Friday at 5 pm",
  ])
    expect(displayed).toContain(text);
  for (const text of ["internal", "private", box.draft.id, "(clear)"])
    expect(displayed).not.toContain(text);
  box.segment.name = "Renamed workshop subscribers";
  box.provider.mockClear();
  expect(await box.click("approve", "100000000000000010")).toEqual({ kind: "rejected" });
  expect(await box.click("approve")).toMatchObject({ kind: "pending" });
  expect(box.provider).toHaveBeenCalledTimes(1);
  expect(box.replies).toEqual([[{ interactionId, optionId: "approve" }]]);
  expect(await box.resume("approve")).toEqual({ status: "allowed" });
  expect(await box.resume("approve")).toMatchObject({ status: "rejected" });
  expect((await box.record()).map((record) => record.status).unwrapOr("missing")).toBe("executing");
});

test.serial(
  "Cancel works while the draft service is down and survives a lost acknowledgement",
  async () => {
    using stack = new DisposableStack();
    const box = await fixture(stack);
    box.provider.mockClear().mockResolvedValue(Response.error());
    expect(await box.click("deny", "100000000000000010")).toEqual({ kind: "rejected" });
    expect(await box.click("deny")).toMatchObject({ kind: "pending" });
    expect(await box.click("approve")).toEqual({ kind: "rejected" });
    expect(await box.poll()).toBe("closed");
    const denied = [{ interactionId, optionId: "deny" }];
    expect(box.replies).toEqual([denied, denied]);
    expect(box.keys.size).toBe(1);
    expect(await box.resume("deny")).toEqual({ status: "allowed" });
    expect(await box.resume("approve")).toMatchObject({ status: "rejected" });
    expect(box.provider).not.toHaveBeenCalled();
    expect((await box.record()).map((record) => record.status).unwrapOr("missing")).toBe("denied");
  },
);

test.serial("editing the audience invalidates an open broadcast approval", async () => {
  using stack = new DisposableStack();
  const box = await fixture(stack);
  box.draft.segment_id = crypto.randomUUID();
  expect(await box.click("approve")).toEqual({ kind: "rejected" });
  expect(box.replies).toHaveLength(0);
  expect((await box.record()).map((record) => record.status).unwrapOr("missing")).toBe(
    "invalidated",
  );
});

test.serial("Eve refuses a changed message between the Discord click and dispatch", async () => {
  using stack = new DisposableStack();
  const box = await fixture(stack);
  expect(await box.click("approve")).toMatchObject({ kind: "pending" });
  box.draft.text = "Changed after review";
  expect(await box.resume("approve")).toMatchObject({ status: "rejected" });
  expect((await box.record()).map((record) => record.status).unwrapOr("missing")).toBe(
    "invalidated",
  );
});

test.serial("an unrelated segment label cannot replace the saved recipient group", async () => {
  using stack = new DisposableStack();
  const box = await fixture(stack);
  box.segment.id = crypto.randomUUID();
  const next = await box.poll();
  if (next === "closed" || next === "unavailable") return panic("Missing fallback preview");
  expect(next.text).toContain(box.draft.segment_id);
  expect(next.text).not.toContain(box.segment.name);
  expect(next.id).toBe(box.card.id);
});
