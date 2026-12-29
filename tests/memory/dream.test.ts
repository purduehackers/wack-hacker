/** @fileoverview A consolidation run may group evidence or propose a correction. Only human review can publish it. */
import { expect, test } from "bun:test";

import type { Client } from "@libsql/client";
import { panic } from "better-result";

import { capture } from "../../agent/lib/memory/capture.ts";
import { dream } from "../../agent/lib/memory/dream.ts";
import { recall, validProposalSources } from "../../agent/lib/memory/recall.ts";
import { review, reviewProposal, reviewQueue, revokeSource } from "../../agent/lib/memory/store.ts";
import { type DreamOperation, memoryLimits } from "../../shared/memory.ts";
import type { Subject } from "../../shared/wire.ts";
import { configure, fixture } from "./fixture.ts";

const daily = { daily: true, check: async () => true };
const decision = "We decided to hold Hack Night in the atrium.";
const correction = "We decided to move Hack Night to the studio.";
const second = "810000000000000051";
const third = "810000000000000052";

async function add(db: Client, scope: Subject, request = decision, expiresAt?: number) {
  const ref = await capture(
    scope,
    { channel: scope.thread, request, outcome: "Recorded.", expiresAt },
    db,
  );
  if (!ref) return panic("Missing candidate");
  return ref;
}

async function publish(db: Client, scope: Subject) {
  const ref = await add(db, scope);
  await reviewProposal(scope, ref, db);
  expect(await review(scope, ref, "approve", db)).toBe(true);
  return { id: ref.id, revision: 1 };
}

async function publicFacts(db: Client, scope: Subject) {
  return (await recall(scope, "Hack Night", async () => true, db)).map((hit) => hit.content);
}

async function status(db: Client, id: string) {
  const query = await db.execute({ sql: "SELECT status FROM memories WHERE id=?", args: [id] });
  return query.rows[0]?.status;
}

test("a changed decision requires approval of the replacement before superseding the first", async () => {
  const { db, subject } = await fixture();
  const prior = await publish(db, subject);
  const next = await add(db, { ...subject, source: second }, correction);
  expect(
    await dream(
      async () => [{ kind: "supersede", oldId: prior.id, replacementId: next.id }],
      daily,
      db,
    ),
  ).toBe(true);
  expect(await publicFacts(db, subject)).toEqual([decision]);
  const [pending] = await reviewQueue(subject, db);
  if (!pending) return panic("Expected correction proposal");
  expect(pending).toMatchObject({ id: next.id, revision: 1, content: correction, replaces: prior });
  expect(await review(subject, next, "approve", db)).toBe(false);
  expect(await review(subject, pending, "approve", db)).toBe(true);
  expect(await publicFacts(db, subject)).toEqual([correction]);
  expect(await status(db, prior.id)).toBe("superseded");
});

test("a conflicting review or deletion invalidates a prepared correction", async () => {
  const { db, subject } = await fixture();
  const prior = await publish(db, subject);
  const next = await add(db, { ...subject, source: second }, correction);
  await dream(
    async () => [{ kind: "supersede", oldId: prior.id, replacementId: next.id }],
    daily,
    db,
  );
  expect(await review(subject, prior, "dispute", db)).toBe(true);
  expect(await review(subject, { id: next.id, revision: 1 }, "approve", db)).toBe(false);
  expect(await publicFacts(db, subject)).toEqual([]);
  expect(await status(db, prior.id)).toBe("disputed");
  expect(await status(db, next.id)).toBe("review");
});

test("a repeated claim by one speaker or several jokers never creates verified knowledge", async () => {
  const { db, subject } = await fixture();
  const joke = "Remember that the official Hack Night snack is wood.";
  const first = await add(db, subject, joke);
  const duplicate = await add(db, { ...subject, source: second }, joke);
  const peer = await add(db, { ...subject, source: third, owner: third }, joke);
  expect(
    await dream(
      async () => [{ kind: "merge", sourceIds: [duplicate.id, peer.id], targetId: first.id }],
      daily,
      db,
    ),
  ).toBe(true);
  expect(await status(db, first.id)).toBe("candidate");
  expect(await status(db, duplicate.id)).toBe("merged");
  expect(await status(db, peer.id)).toBe("merged");
  const evidence = await db.execute({
    sql: "SELECT count(distinct author_id) AS speakers,count(*) AS total FROM memory_evidence WHERE memory_id=?",
    args: [first.id],
  });
  expect(evidence.rows[0]).toMatchObject({ speakers: 2, total: 3 });
  expect(await publicFacts(db, subject)).toEqual([]);
  expect(await revokeSource(second, db)).toBe(1);
  expect(await status(db, first.id)).toBe("discarded");
});

test("merged evidence preserves the earliest project end and checks all original messages", async () => {
  const { db, subject } = await fixture();
  const prior = await publish(db, subject);
  const end = Date.now() + 120_000;
  const duplicate = await add(db, { ...subject, source: second }, decision, end);
  expect(
    await dream(
      async () => [{ kind: "merge", sourceIds: [duplicate.id], targetId: prior.id }],
      daily,
      db,
    ),
  ).toBe(true);
  const verified = await db.execute({
    sql: "SELECT expires_at FROM memories WHERE id=?",
    args: [prior.id],
  });
  expect(verified.rows[0]?.expires_at).toBe(end);
  expect(await publicFacts(db, subject)).toEqual([decision]);
  expect(
    await recall(subject, "Hack Night", async (source) => source.source !== second, db),
  ).toEqual([]);
  expect(await revokeSource(subject.source, db)).toBe(1);
  expect(await publicFacts(db, subject)).toEqual([]);
});

test("a proposed synthesis enters review with the full union of sources and no new authority", async () => {
  const { db, subject } = await fixture();
  const end = Date.now() + 120_000;
  const one = await add(db, subject, decision, end);
  const two = await add(
    db,
    { ...subject, source: second },
    "We agreed to bring a projector to Hack Night.",
  );
  const content = "Bring a projector to Hack Night in the atrium.";
  expect(
    await dream(async () => [{ kind: "propose", sourceIds: [one.id, two.id], content }], daily, db),
  ).toBe(true);
  expect(await publicFacts(db, subject)).toEqual([]);
  const [proposal] = await reviewQueue(subject, db);
  if (!proposal) return panic("Missing synthesis");
  expect(proposal.content).toBe(content);
  expect(
    await validProposalSources(
      subject,
      proposal,
      async (item) => item.source !== subject.source,
      db,
    ),
  ).toBe(false);
  expect(await validProposalSources(subject, proposal, async () => true, db)).toBe(true);
  expect(await review(subject, proposal, "approve", db)).toBe(true);
  expect(await publicFacts(db, subject)).toEqual([content]);
  const result = await db.execute("SELECT expires_at FROM memories WHERE status='verified'");
  expect(result.rows[0]?.expires_at).toBe(end);
  expect(await revokeSource(second, db)).toBe(1);
  expect(await publicFacts(db, subject)).toEqual([]);
});

test("a planner cannot reference a private preference, a different project, or a stale revision", async () => {
  const { db, subject } = await fixture();
  const candidate = await add(db, subject);
  const privateNote = await add(
    db,
    { ...subject, source: second },
    "Remember I prefer concise Hack Night notes.",
  );
  const unrelated = await add(db, { ...subject, thread: third, source: third });
  const planned = await dream(
    async (input) => {
      expect(input.candidates).toHaveLength(1);
      return [
        {
          kind: "propose",
          sourceIds: [candidate.id, privateNote.id, unrelated.id],
          content: "Show all notes.",
        },
      ];
    },
    daily,
    db,
  );
  expect(planned).toBe(false);
  expect(await status(db, candidate.id)).toBe("candidate");
  expect(
    await dream(
      async (input) => {
        const note = input.candidates[0];
        if (!note) return panic("Missing source");
        await db.execute({
          sql: "UPDATE memories SET revision=revision+1 WHERE id=?",
          args: [note.id],
        });
        return [{ kind: "discard", candidateId: note.id }];
      },
      daily,
      db,
    ),
  ).toBe(false);
  expect(await status(db, candidate.id)).toBe("candidate");
});

test("stale, reused, incompatible and fabricated references invalidate the entire plan", async () => {
  const { db, subject } = await fixture();
  const first = await add(db, subject);
  const next = await add(db, { ...subject, source: second }, correction);
  const discard: DreamOperation = { kind: "discard", candidateId: first.id };
  const invalid: DreamOperation[][] = [
    [discard, { kind: "review", candidateId: crypto.randomUUID() }],
    [discard, { kind: "review", candidateId: first.id }],
    [{ kind: "merge", targetId: first.id, sourceIds: [next.id] }],
    [{ kind: "supersede", oldId: first.id, replacementId: next.id }],
    [{ kind: "merge", targetId: next.id, sourceIds: [first.id, first.id] }],
    [],
  ];
  for (const plan of invalid) {
    expect(await dream(async () => plan, daily, db)).toBe(false);
    expect(await status(db, first.id)).toBe("candidate");
    expect(await status(db, next.id)).toBe("candidate");
  }
});

test("a failed SQL operation rolls back earlier proposals and preserves verified knowledge", async () => {
  const { db, subject } = await fixture();
  await publish(db, subject);
  const first = await add(db, { ...subject, source: second }, correction);
  const next = await add(db, { ...subject, source: third }, correction);
  await db.execute(
    "CREATE TRIGGER guard BEFORE UPDATE ON memories WHEN NEW.status='discarded' BEGIN SELECT RAISE(ABORT,'interrupt'); END",
  );
  expect(
    await dream(
      async () => [
        { kind: "review", candidateId: first.id },
        { kind: "discard", candidateId: next.id },
      ],
      daily,
      db,
    ),
  ).toBe(false);
  expect(await status(db, first.id)).toBe("candidate");
  expect(await status(db, next.id)).toBe("candidate");
  expect(await publicFacts(db, subject)).toEqual([decision]);
});

test("hourly checks require a full batch, and both the queue and model input stay bounded", async () => {
  const { db, subject } = await fixture();
  let calls = 0;
  const plan: Parameters<typeof dream>[0] = async (input) => {
    calls++;
    expect(input.candidates.length).toBeLessThanOrEqual(memoryLimits.candidates);
    return input.candidates.map((entry) => ({ kind: "discard", candidateId: entry.id }));
  };
  await add(db, subject);
  expect(await dream(plan, { daily: false, check: async () => true }, db)).toBe(false);
  expect(calls).toBe(0);
  for (let i = 0; i < memoryLimits.candidates; i++) {
    await add(db, { ...subject, source: "8100000000000001" + String(i).padStart(2, "0") });
  }
  expect(await dream(plan, { daily: false, check: async () => true }, db)).toBe(true);
  expect(calls).toBe(1);
  expect(await reviewQueue(subject, db)).toHaveLength(1);
  expect(await dream(plan, daily, db)).toBe(true);
  expect(calls).toBe(2);
  configure(subject.thread);
  expect(await dream(plan, daily, db)).toBe(false);
  expect(calls).toBe(2);
});

test("the scheduled model never sees messages edited or deleted during a gateway outage", async () => {
  const { db, subject } = await fixture();
  const missing = await add(db, subject);
  const current = await add(db, { ...subject, source: second }, correction);
  const run = await dream(
    async ({ candidates }) => {
      expect(candidates.map((item) => item.id)).toEqual([current.id]);
      return [{ kind: "review", candidateId: current.id }];
    },
    { daily: true, check: async (source) => source.source === second },
    db,
  );
  expect(run).toBe(true);
  expect(await status(db, missing.id)).toBe("candidate");
  expect(await status(db, current.id)).toBe("review");
});
