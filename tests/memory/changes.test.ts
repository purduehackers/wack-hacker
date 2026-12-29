/** @fileoverview Exercise the approval bridge and both receipt stores with offline Discord evidence. */
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { panic, Result } from "better-result";
import type { SessionInfo } from "eve/context";
import type { Interaction } from "eve/events";

import { ActionStore } from "../../agent/lib/actions.ts";
import { decideMemory, memoryProposal, verifyMemory } from "../../agent/lib/memory-interaction.ts";
import { capture } from "../../agent/lib/memory/capture.ts";
import {
  boundChange,
  reviewInput,
  reviewTarget,
  type Mutation,
} from "../../agent/lib/memory/changes.ts";
import * as evidence from "../../agent/lib/memory/discord.ts";
import { dream } from "../../agent/lib/memory/dream.ts";
import { recall, validReviewRefs } from "../../agent/lib/memory/recall.ts";
import { readReviewQueue, review, reviewProposal } from "../../agent/lib/memory/store.ts";
import * as access from "../../shared/access.ts";
import * as storage from "../../shared/database.ts";
import type { Decision } from "../../shared/wire.ts";
import { configure, fixture } from "./fixture.ts";

const statement = "We decided to hold the workshop on Fridays.";
const other = "810000000000000005";
const visible = async () => true;

async function setup(cleanup: DisposableStack, request = statement) {
  const { db, subject } = await fixture();
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../migrations/0004_operations.sql")).text(),
  );
  const before = process.env.WACK_MEMORY_REVIEW;
  process.env.WACK_MEMORY_REVIEW = "1";
  cleanup.defer(() => {
    if (before === undefined) delete process.env.WACK_MEMORY_REVIEW;
    else process.env.WACK_MEMORY_REVIEW = before;
  });
  const storageCheck = spyOn(storage, "database").mockReturnValue(db);
  cleanup.defer(() => storageCheck.mockRestore());
  const accessCheck = spyOn(access, "recheckCapability").mockResolvedValue(true);
  cleanup.defer(() => accessCheck.mockRestore());
  const sourceCheck = spyOn(evidence, "restSourceCheck").mockReturnValue(visible);
  cleanup.defer(() => sourceCheck.mockRestore());
  const ref = await capture(subject, { channel: subject.thread, request, outcome: "Noted." }, db);
  if (!ref || !(await reviewProposal(subject, ref, db))) return panic("Missing proposal.");
  expect(await review(subject, ref, "approve", db)).toBe(true);
  const current = access.discordAuth(subject);
  const session: SessionInfo = {
    id: "session",
    auth: { current, initiator: current },
    turn: { id: "turn", sequence: 1, metadata: { source: subject.source } },
  };
  async function card(input: Mutation, expiresAt = Date.now() + 60_000) {
    const callId = crypto.randomUUID();
    const entry: Interaction = {
      call: {
        callId,
        name: "review_memory",
        input: {
          id: input.id,
          revision: input.revision,
          ...(input.decision && { decision: input.decision }),
        },
      },
      status: "open",
      stepIndex: 0,
      interactionId: crypto.randomUUID(),
      turnId: session.turn.id,
      request: { kind: "approval", prompt: "Memory change" },
    };
    const proposed = await memoryProposal(subject, entry, session.id, expiresAt);
    if (proposed === "closed" || proposed === "unavailable" || !proposed.record)
      return panic("No card.");
    const op: Decision = {
      ...subject,
      action: "respond",
      actor: subject.owner,
      decision: "approve",
      session: session.id,
      turn: session.turn.id,
      id: proposed.record.id,
    };
    return {
      refresh: () => memoryProposal(subject, entry, session.id, expiresAt),
      text: proposed.text,
      status: proposed.record.status,
      decide: (decision: Decision["decision"], actor = subject.owner) =>
        decideMemory(new ActionStore(db), { ...op, decision, actor }, proposed.input, proposed.ref),
      issue: (action = input) =>
        verifyMemory(session, callId, action, new AbortController().signal),
    };
  }
  return {
    db,
    subject,
    approved: { ...ref, revision: ref.revision + 1 },
    card,
    accessCheck,
    sourceCheck,
  };
}

test("an unavailable Discord source leaves the bound decision recoverable without granting access", async () => {
  using cleanup = new DisposableStack();
  const { card, approved, sourceCheck } = await setup(cleanup);
  const change = await card({ ...approved, decision: "dispute" });
  const read = spyOn(access, "discordRead").mockImplementation(async (_path, unavailable) => {
    unavailable?.();
    return {};
  });
  cleanup.defer(() => read.mockRestore());
  sourceCheck.mockImplementationOnce((_scope, reader) => async () => {
    await reader?.("/users/@me");
    return false;
  });
  expect(await change.refresh()).toBe("unavailable");
  expect(await change.issue()).toEqual({ status: "failed" });
  expect(await change.refresh()).toMatchObject({ record: { status: "pending" } });
  expect(await change.decide("approve")).toMatchObject({ value: { status: "authorized" } });
  expect(await change.issue()).toMatchObject({ status: "confirmed" });
});

test("list requests cannot change knowledge or supply a reviewer", () => {
  const ref = { id: crypto.randomUUID(), revision: 1 };
  for (const input of [
    {},
    { list: "verified" },
    { list: "disputed" },
    ref,
    { ...ref, decision: "revoke" },
  ])
    expect(reviewInput.safeParse(input).success).toBe(true);
  for (const input of [
    { decision: "resolve" },
    { id: ref.id },
    { revision: 0 },
    { ...ref, list: "verified" },
    { ...ref, decision: "approve" },
    { ...ref, actor: other },
    { list: "all" },
  ])
    expect(reviewInput.safeParse(input).success).toBe(false);
});

test("dispute, resolve and revoke require a fresh bound card each time", async () => {
  using cleanup = new DisposableStack();
  const { db, subject, approved, card } = await setup(cleanup);
  let ref = approved;
  for (const decision of ["dispute", "resolve", "revoke"] as const) {
    const input = { ...ref, decision };
    const state = decision === "resolve" ? "disputed" : "verified";
    expect(await readReviewQueue(subject, db, state)).toMatchObject([ref]);
    const step = await card(input);
    expect(step.text.toLowerCase()).toContain(decision);
    expect(step.text).toContain(statement);
    expect(await step.issue()).toEqual({ status: "failed" });
    expect(Result.isError(await step.decide("approve", other))).toBe(true);
    expect(Result.isError(await step.decide("deny", other))).toBe(true);
    expect(await step.decide("approve")).toMatchObject({ value: { status: "authorized" } });
    const saved = await step.issue();
    expect(saved.status).toBe("confirmed");
    expect(await step.issue()).toEqual(saved);
    expect(await step.issue({ ...input, id: crypto.randomUUID() })).toEqual({ status: "failed" });
    expect(await readReviewQueue(subject, db, state)).toEqual([]);
    expect(await recall(subject, "workshop", visible, db)).toHaveLength(
      Number(decision === "resolve"),
    );
    expect(Result.isError(await reviewTarget(subject, input, visible, db))).toBe(true);
    ref = { ...ref, revision: ref.revision + 1 };
  }
  expect((await db.execute("SELECT status, content FROM memories")).rows).toMatchObject([
    { status: "revoked", content: "[removed]" },
  ]);
  expect(
    (
      await db.execute(
        "SELECT decision FROM memory_reviews WHERE action_id IS NOT NULL ORDER BY revision",
      )
    ).rows,
  ).toMatchObject([{ decision: "dispute" }, { decision: "resolve" }, { decision: "revoke" }]);
});

test("a denial or a stale approval cannot retire a verified record", async () => {
  using cleanup = new DisposableStack();
  const { db, subject, approved, card, accessCheck, sourceCheck } = await setup(cleanup);
  const input = { ...approved, decision: "revoke" as const };
  const denied = await card(input);
  expect(await denied.decide("deny")).toMatchObject({ value: { status: "denied" } });
  expect(await denied.issue()).toEqual({ status: "failed" });
  const expired = await card(input, Date.now() - 1);
  expect(expired.status).toBe("expired");
  expect(await expired.issue()).toEqual({ status: "failed" });
  const changed = await card(input);
  await changed.decide("approve");
  expect((await changed.issue({ ...approved, decision: "dispute" })).status).not.toBe("confirmed");
  const role = await card(input);
  await role.decide("approve");
  accessCheck.mockResolvedValue(false);
  expect(await role.issue()).toEqual({ status: "failed" });
  accessCheck.mockResolvedValue(true);
  const lost = await card(input);
  await lost.decide("approve");
  sourceCheck.mockReturnValue(async () => false);
  expect(await lost.issue()).toEqual({ status: "failed" });
  expect(await readReviewQueue(subject, db, "verified")).toMatchObject([approved]);
});

test("preferences use a private content binding and require the original owner", async () => {
  using cleanup = new DisposableStack();
  const { db, subject, approved, card } = await setup(
    cleanup,
    "Remember I prefer concise workshop notes.",
  );
  const input = { ...approved, decision: "dispute" as const };
  const hidden = await card(input);
  expect(hidden.text).not.toContain("concise");
  const hit = await reviewTarget(subject, input, visible, db);
  if (Result.isError(hit)) return panic("Expected a private preference.");
  expect(boundChange(hit.value, "dispute")).not.toEqual(
    boundChange({ ...hit.value, content: "New value" }, "dispute"),
  );
  const peer = { ...subject, owner: other };
  expect(await readReviewQueue(peer, db, "verified")).toEqual([]);
  expect(Result.isError(await reviewTarget(peer, input, visible, db))).toBe(true);
});

test("shared cards name the audience and stale listings cannot disclose references", async () => {
  using cleanup = new DisposableStack();
  const { db, subject, card } = await setup(cleanup);
  configure(subject.parent, false, true);
  const sibling = { ...subject, thread: other, source: "810000000000000066" };
  const ref = await capture(
    sibling,
    { channel: sibling.thread, request: statement, outcome: "Noted." },
    db,
  );
  if (!ref) return panic("Missing shared proposal.");
  expect(await validReviewRefs(subject, [ref], visible, db, "pending")).toEqual(Result.ok([ref]));
  expect(await validReviewRefs(subject, [ref], async () => false, db, "pending")).toEqual(
    Result.ok([]),
  );
  const pending = await card(ref);
  expect(pending.text).toContain("parent channel");
  expect(await pending.decide("approve")).toMatchObject({ value: { status: "authorized" } });
  expect((await pending.issue()).status).toBe("confirmed");
  expect(await validReviewRefs(subject, [ref], visible, db, "pending")).toEqual(Result.ok([]));
  const input = { ...ref, revision: ref.revision + 1, decision: "dispute" as const };
  const dispute = await card(input);
  expect(dispute.text).toContain("parent channel");
  const duringCheck = async () => {
    await dispute.decide("approve");
    expect((await dispute.issue()).status).toBe("confirmed");
    return true;
  };
  expect(await validReviewRefs(subject, [input], duringCheck, db, "verified")).toEqual(
    Result.ok([]),
  );
});

test("replacement cards require evidence for the prior revision and the proposal", async () => {
  using cleanup = new DisposableStack();
  const { db, subject, approved, card, sourceCheck } = await setup(cleanup);
  const updated = await capture(
    { ...subject, source: other },
    {
      channel: subject.thread,
      request: "We decided to move the workshop to Saturday.",
      outcome: "Noted.",
    },
    db,
  );
  if (!updated) return panic("Missing amendment.");
  await dream(
    async () => [{ kind: "supersede", oldId: approved.id, replacementId: updated.id }],
    { daily: true, check: visible },
    db,
  );
  const [pending] = (await readReviewQueue(subject, db)) ?? [];
  if (!pending?.replaces) return panic("Expected a superseding amendment.");
  const ref = { id: pending.id, revision: pending.revision };
  const proposed = await card(ref);
  expect(proposed.text).toContain(approved.id);
  await proposed.decide("approve");
  sourceCheck.mockReturnValue(async ({ source }) => source === other);
  expect(await proposed.issue()).toEqual({ status: "failed" });
  expect(await readReviewQueue(subject, db, "verified")).toMatchObject([approved]);
});
