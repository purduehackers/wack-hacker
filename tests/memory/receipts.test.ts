/** @fileoverview Compare the Eve stream, persisted approval and live evidence across retries and invalidation. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { emptySessionView, foldEvents, type Fact } from "eve/events";

import { ActionStore, actionId } from "../../agent/lib/actions.ts";
import { dream } from "../../agent/lib/memory/dream.ts";
import { checkEvidence } from "../../agent/lib/memory/evidence.ts";
import { recall, stillVisible } from "../../agent/lib/memory/recall.ts";
import { captureTurn } from "../../agent/lib/memory/receipts.ts";
import { reviewQueue, revokeSource, row } from "../../agent/lib/memory/store.ts";
import { effectRequest, type Effect } from "../../shared/effects.ts";
import { memoryLimits } from "../../shared/memory.ts";
import { wireNull } from "../../shared/wire.ts";
import { configure, fixture } from "./fixture.ts";

const messageId = "810000000000000008";
const approver = "810000000000000009";
const content = "Sensitive announcement details";
const announcement: Effect = { kind: "announce", content };
const topic: Effect = { kind: "topic", previous: "Sensitive prior topic", topic: content };
const grant: Effect = {
  kind: "grant",
  memberId: "810000000000000010",
  roleId: "810000000000000011",
};
const sessionId = "session";
const turnId = "turn";
const callId = "call";
const allow = async () => true;

function replay(input: Effect, providerReceipt: string) {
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
        capability: { kind: "tool", name: "organizer_action" },
        input,
      },
    },
    {
      type: "call.settled",
      data: { callId, outcome: "completed", output: { status: "confirmed", providerReceipt } },
    },
  ];
  return foldEvents(
    emptySessionView(),
    facts.map((item, line) => ({
      ...item,
      meta: { at: new Date(line).toISOString(), position: { line, index: 0 } },
    })),
  );
}

async function scenario(input: Effect = announcement) {
  const { subject, db } = await fixture();
  await db.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../migrations/0004_operations.sql")).text(),
  );
  const store = new ActionStore(db);
  const request = effectRequest(subject, input, {
    sessionId,
    turnId,
    callId,
    interactionId: "interaction",
    expiresAt: Date.now() + 60_000,
  });
  const id = actionId(request);
  const receipt =
    input.kind === "announce"
      ? "discord:message:" + messageId
      : input.kind === "topic"
        ? ["discord", "topic", subject.parent, id].join(":")
        : ["discord", "grant", input.memberId, input.roleId, id].join(":");
  const owner = input.kind === "grant" ? approver : subject.owner;
  expect(await store.propose(request, allow)).toMatchObject({ value: { status: "pending" } });
  expect(await store.decide(request, owner, true, allow)).toMatchObject({
    value: { status: "authorized" },
  });
  const op = { ...subject, session: sessionId };
  const task = {
    turnId,
    status: "settled",
    outcome: "completed",
    metadata: { source: subject.source, channel: subject.parent, request: content },
  } as const;
  const view = replay(input, receipt);
  const services = { db, recheck: allow };
  return {
    db,
    op,
    task,
    services,
    view,
    receipt,
    async confirm(providerReceipt = receipt) {
      const provider = async () => ({ status: "confirmed" as const, providerReceipt });
      expect(await store.dispatch(request, allow, provider)).toMatchObject({
        value: { status: "confirmed" },
      });
    },
    async capture() {
      await captureTurn(op, task, content, view, services);
    },
  };
}

for (const operation of [announcement, topic, grant]) {
  test(
    "a confirmed " +
      operation.kind +
      " yields one verified fact and a separate procedure for review",
    async () => {
      const run = await scenario(operation);
      const { db, op } = run;
      await run.confirm();
      await run.capture();
      await run.capture();
      const records = await db.execute("SELECT kind,status,content FROM memories ORDER BY kind");
      expect(records.rows).toMatchObject([
        { kind: "fact", status: "verified" },
        { kind: "procedure", status: "candidate" },
      ]);
      expect(JSON.stringify(records.rows)).not.toMatch(/Sensitive|8100|discord:/u);
      const evidence = await db.execute(
        "SELECT source_type, count(*) AS copies FROM memory_evidence GROUP BY source_type ORDER BY source_type",
      );
      expect(evidence.rows).toMatchObject([
        { source_type: "discord", copies: 2 },
        { source_type: "receipt", copies: 2 },
      ]);
      const hits = await recall(op, "Wack", allow, db);
      expect(hits.map((entry) => entry.kind)).toEqual(["fact"]);
      expect(await reviewQueue(op, db)).toMatchObject([{ kind: "procedure" }]);
      const references = hits.map(({ id, revision }) => ({ id, revision }));
      expect(await stillVisible(op, references, allow, db)).toBe(true);
      expect(await stillVisible(op, references, async () => false, db)).toBe(false);
      expect(await revokeSource(op.source, db)).toBe(2);
      expect(await stillVisible(op, references, allow, db)).toBe(false);
      await run.capture();
      expect(await recall(op, "Wack", allow, db)).toEqual([]);
    },
  );
}

test("a model claim, pending effect, changed arguments, wrong requester or stale session cannot establish a receipt", async () => {
  const run = await scenario();
  const { db, op, view, receipt, task, services } = run;
  await run.capture();
  await run.confirm();
  await captureTurn(op, task, content, replay(topic, receipt), services);
  await captureTurn(
    op,
    task,
    content,
    replay(announcement, "discord:message:" + approver),
    services,
  );
  await captureTurn({ ...op, owner: approver }, task, content, view, services);
  await captureTurn({ ...op, session: "other" }, task, content, view, services);
  await captureTurn(op, { ...task, turnId: "other" }, content, view, services);
  await captureTurn(op, { ...task, outcome: "cancelled" }, content, view, services);
  await captureTurn(op, task, content, view, { db, recheck: async () => false });
  await captureTurn(op, task, content, emptySessionView(), services);
  await captureTurn(
    op,
    { ...task, metadata: { ...task.metadata, request: "" } },
    content,
    view,
    services,
  );
  expect((await db.execute("SELECT id FROM memories")).rows).toEqual([]);
});

test("an opaque, mismatched provider receipt remains quarantined even if Eve repeats it", async () => {
  const run = await scenario();
  const value = "discord:message:NOT-A-SNOWFLAKE";
  await run.confirm(value);
  await captureTurn(run.op, run.task, content, replay(announcement, value), run.services);
  expect((await run.db.execute("SELECT id FROM memories")).rows).toEqual([]);
});

test("an action cannot survive an interrupted evidence insert or a receipt invalidated during source checks", async () => {
  const run = await scenario();
  const { db, op } = run;
  await run.confirm();
  await db.execute(`CREATE TRIGGER interrupt BEFORE INSERT ON memory_evidence WHEN NEW.source_type='receipt'
    BEGIN SELECT RAISE(ABORT,'stop'); END`);
  await run.capture();
  expect((await db.execute("SELECT id FROM memories")).rows).toEqual([]);
  await db.execute("DROP TRIGGER interrupt");
  await run.capture();
  expect(await recall(op, "Wack", allow, db)).toHaveLength(1);
  const hits = await recall(
    op,
    "Wack",
    async () => {
      await db.execute("UPDATE action_records SET status='unknown',provider_receipt=NULL");
      return true;
    },
    db,
  );
  expect(hits).toEqual([]);
  await db.execute(
    "UPDATE action_records SET status='confirmed',provider_receipt='discord:message:" +
      approver +
      "'",
  );
  expect(await recall(op, "Wack", allow, db)).toEqual([]);
  await db.execute("DELETE FROM memory_evidence WHERE source_type='receipt'");
  expect(await recall(op, "Wack", allow, db)).toEqual([]);
});

test("reviewed procedure candidates keep the action receipt and original message, even during parent-wide consolidation", async () => {
  const run = await scenario();
  const { db, op } = run;
  configure(op.parent, true, true);
  process.env.ORGANIZER_CHANNEL_IDS = op.parent;
  await run.confirm();
  await run.capture();
  expect(await recall(op, "Wack", allow, db)).toHaveLength(1);
  expect(await recall({ ...op, thread: op.parent }, "Wack", allow, db)).toEqual([]);
  expect(await recall({ ...op, thread: approver }, "Wack", allow, db)).toEqual([]);
  const applied = await dream(
    async ({ candidates }) => {
      const item = candidates[0];
      if (!item) return [];
      return [
        { kind: "propose", sourceIds: [item.id], content: "Confirm the exact announcement." },
      ];
    },
    { daily: true, check: allow },
    db,
  );
  expect(applied).toBe(true);
  expect(await reviewQueue(op, db)).toMatchObject([
    { kind: "procedure", content: "Confirm the exact announcement." },
  ]);
  expect(await reviewQueue({ ...op, thread: approver }, db)).toEqual([]);
  expect(await revokeSource(op.source, db)).toBe(2);
});

test("expired actions cannot be recaptured as fresh observations", async () => {
  const run = await scenario();
  await run.confirm();
  await run.db.execute({
    sql: "UPDATE action_records SET updated_at=?",
    args: [Date.now() - memoryLimits.reviewMs],
  });
  await run.capture();
  expect((await run.db.execute("SELECT id FROM memories")).rows).toEqual([]);
});

test("a shared Discord source must pass each parent visibility check independently", async () => {
  const run = await scenario();
  await run.confirm();
  await run.capture();
  const { db, op } = run;
  const rows = await db.execute("SELECT * FROM memories ORDER BY kind");
  const candidates = row.array().parse(rows.rows);
  const parents = new Set<string>();
  const checked = await checkEvidence(
    db,
    candidates.map((item) => (item.kind === "fact" ? item : { ...item, parent_id: approver })),
    async ({ parent }) => {
      if (parent) parents.add(parent);
      return parent === op.parent;
    },
  );
  expect(parents).toEqual(new Set([op.parent, approver]));
  expect(checked.map((item) => item.kind)).toEqual(["fact"]);
});

test("parent-origin receipts stay in the parent even after project sharing is enabled", async () => {
  const run = await scenario();
  const { db, op, task, view, services } = run;
  const room = { ...op, thread: op.parent };
  await run.confirm();
  await captureTurn(room, task, content, view, services);
  configure(op.parent, false, true);
  const facts = await recall(room, "Wack", allow, db);
  expect(facts).toHaveLength(1);
  expect(await recall(op, "Wack", allow, db)).toEqual([]);
  expect(await stillVisible(op, facts, allow, db)).toBe(false);
});

test("a missing action table cannot prevent explicit memory capture or confer verification", async () => {
  const { db, op, task, view, services } = await scenario();
  await db.execute("DROP TABLE action_records");
  await captureTurn(
    op,
    {
      ...task,
      metadata: {
        ...task.metadata,
        request: "Remember that we decided to print the badges on Tuesday",
      },
    },
    content,
    view,
    services,
  );
  const rows = await db.execute("SELECT kind,status FROM memories");
  expect(rows.rows).toMatchObject([{ kind: "observation", status: "candidate" }]);
});
