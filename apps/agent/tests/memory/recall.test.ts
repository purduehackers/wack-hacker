/** @fileoverview Exercise ordinary recall and final delivery against reviewed, revisioned libSQL rows. */

import { expect, spyOn, test } from "bun:test";

import type { Client } from "@libsql/client";
import { panic } from "better-result";

import { capture } from "../../lib/memory/capture.ts";
import { readMemories, recall, stillVisible } from "../../lib/memory/recall.ts";
import { expire, review, reviewProposal, revokeSource } from "../../lib/memory/store.ts";
import { channelPolicies } from "../../lib/policy.ts";
import type { Subject } from "../../lib/wire.ts";
import { configure, fixture, legacyProject } from "./fixture.ts";

const decision = "We decided to hold the soldering workshop in the atrium.";
const peer = "810000000000000010";
const sibling = "810000000000000011";

async function approved(db: Client, subject: Subject, request = decision, expiresAt?: number) {
  const candidate = await capture(
    subject,
    {
      request,
      proposedKind: "decision",
      outcome: "Recorded for review.",
      channel: subject.thread,
      expiresAt,
    },
    db,
  );
  if (!candidate) return panic("No candidate for review");
  const card = await reviewProposal(subject, candidate, db);
  if (!card) return panic("No review card");
  expect(await review(subject, card, "approve", db)).toBe(true);
  return { id: card.id, revision: card.revision + 1 };
}

async function visible() {
  return true;
}

test("greetings avoid storage and unrelated queries skip Discord reads", async () => {
  const { db, subject } = await fixture();
  await approved(db, subject);
  const reads = spyOn(db, "execute");
  let sourceReads = 0;
  const check = async () => {
    sourceReads += 1;
    return true;
  };
  for (const prompt of ["meowdy!", "Hi", "Good morning.", "thanks"])
    expect(await recall(subject, prompt, check, db)).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
  expect(await recall(subject, "camera mount", check, db)).toEqual([]);
  expect(reads).toHaveBeenCalled();
  expect(sourceReads).toBe(0);
  expect(await recall(subject, "what did we decide about soldering?", check, db)).toHaveLength(1);
  expect(sourceReads).toBe(1);
  reads.mockRestore();
});

test("team decisions follow organizers between threads and disappear on revocation", async () => {
  const { db, subject } = await fixture();
  const parent = { ...subject, thread: subject.parent, source: "810000000000000012" };
  const common = await approved(db, parent);
  const local = await approved(db, subject, "We decided the soldering room needs six outlets.");
  const inThread = await recall({ ...subject, owner: peer }, "soldering", visible, db);
  expect(inThread).toHaveLength(2);
  expect(await stillVisible(subject, [common, local], visible, db)).toBe(true);
  for (const other of [parent, { ...subject, thread: sibling }]) {
    expect(await recall(other, "soldering", visible, db)).toHaveLength(2);
    expect(await readMemories(other, [common, local], visible, db)).toHaveLength(2);
    expect(await stillVisible(other, [local], visible, db)).toBe(true);
  }
  const downgraded = { ...subject, organizer: false };
  expect(await recall(downgraded, "soldering", visible, db)).toEqual([]);
  configure(subject.parent, true);
  expect(await recall(downgraded, "soldering", visible, db)).toEqual([]);
  expect(await stillVisible(subject, [common, local], visible, db)).toBe(true);
});

test("reviewed decisions travel between matching organizer rooms only while source access holds", async () => {
  const { db, subject } = await fixture();
  const origin = { ...subject, thread: subject.parent };
  const ref = await approved(db, origin);
  const destination = { ...subject, parent: sibling, thread: sibling };
  const ids = [subject.parent, sibling].join(",");
  process.env.DISCORD_CHANNEL_IDS = ids;
  process.env.ORGANIZER_CHANNEL_IDS = ids;
  const settings = channelPolicies.parse(process.env.WACK_CHANNEL_POLICY);
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    ...settings,
    [sibling]: settings[subject.parent],
  });
  const check = async (source: { parent?: string | undefined; channel: string }) =>
    source.parent === origin.parent && source.channel === origin.parent;
  expect((await recall(destination, "soldering", check, db)).map((hit) => hit.id)).toEqual([
    ref.id,
  ]);
  expect(await stillVisible(destination, [ref], async () => false, db)).toBe(false);
  expect(await recall({ ...destination, organizer: false }, "soldering", visible, db)).toEqual([]);
});

test("a member preference belongs to its speaker across conversations", async () => {
  const { db, subject } = await fixture();
  const ref = await approved(db, subject, "Remember I prefer concise workshop notes.");
  expect(await recall(subject, "workshop notes", visible, db)).toEqual([
    { ...ref, kind: "preference", content: "I prefer concise workshop notes." },
  ]);
  expect(await stillVisible({ ...subject, thread: sibling }, [ref], visible, db)).toBe(true);
  {
    const other = { ...subject, owner: peer };
    expect(await recall(other, "workshop notes", visible, db)).toEqual([]);
    expect(await stillVisible(other, [ref], visible, db)).toBe(false);
  }
});

test("project deadlines survive team recall in another conversation", async () => {
  const { db, subject } = await fixture();
  configure(subject.parent, true);
  process.env.ORGANIZER_CHANNEL_IDS = subject.parent;
  const deadline = Date.now() + 60_000;
  const ref = await approved(db, subject, decision, deadline);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(true);
  expect(await recall({ ...subject, thread: sibling }, "soldering", visible, db)).toHaveLength(1);
  expect(await expire(db, deadline - 1)).toBe(0);
  expect(await expire(db, deadline)).toBe(1);
  expect(await recall(subject, "soldering", visible, db)).toEqual([]);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(false);
});

test("delivery requires the same verified revision and access to every source", async () => {
  const { db, subject } = await fixture();
  const ref = await approved(db, subject);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(true);
  expect(await stillVisible(subject, [ref], async () => false, db)).toBe(false);
  expect(await review(subject, ref, "dispute", db)).toBe(true);
  expect(await recall(subject, "soldering", visible, db)).toEqual([]);
  expect(await review(subject, { ...ref, revision: ref.revision + 1 }, "resolve", db)).toBe(true);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(false);
  expect(await recall(subject, "soldering", visible, db)).toHaveLength(1);
  expect(await revokeSource(subject.source, db)).toBe(1);
  expect(await recall(subject, "soldering", visible, db)).toEqual([]);
});

test("a deletion during Discord I/O invalidates an already selected row", async () => {
  const { db, subject } = await fixture();
  const ref = await approved(db, subject);
  let revoked = 0;
  const hits = await recall(
    subject,
    "soldering",
    async ({ source }) => {
      revoked = await revokeSource(source, db);
      return true;
    },
    db,
  );
  expect(revoked).toBe(1);
  expect(hits).toEqual([]);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(false);
});

test("malformed and cross-audience evidence cannot grant access", async () => {
  const { db, subject } = await fixture();
  const ref = await approved(db, subject);
  await db.execute("UPDATE memory_evidence SET source_scope='public'");
  expect(await recall(subject, "soldering", visible, db)).toEqual([]);
  await db.execute("UPDATE memory_evidence SET source_scope='organizers', source_id='invalid'");
  expect(await stillVisible(subject, [ref], visible, db)).toBe(false);
});

test("the item cap and estimated token budget independently bound the evidence envelope", async () => {
  const { db, subject } = await fixture();
  for (let i = 0; i < 12; i++) {
    const source = "8100000000000010" + String(i).padStart(2, "0");
    await approved(db, { ...subject, source }, "We decided to use workshop station " + i);
    const next = "8100000000000020" + String(i).padStart(2, "0");
    await approved(
      db,
      { ...subject, source: next },
      "We agreed on signage " + i + " " + "焊".repeat(340),
    );
  }
  expect(await recall(subject, "workshop", visible, db)).toHaveLength(8);
  const labels = await recall(subject, "signage", visible, db);
  expect(labels).toHaveLength(2);
  expect(labels.every((item) => item.content.includes("焊"))).toBe(true);
});

test("storage failure skips recall and withholds answers that depended on memory", async () => {
  const { db, subject } = await fixture();
  const ref = await approved(db, subject);
  db.close();
  expect(await recall(subject, "soldering", visible, db)).toEqual([]);
  expect(await stillVisible(subject, [ref], visible, db)).toBe(false);
  expect(await stillVisible(subject, [], visible, db)).toBe(true);
});

test("new decisions follow the requester without widening a legacy project note", async () => {
  const { db, subject } = await fixture();
  configure(subject.parent, true);
  const legacy = await approved(db, subject);
  await legacyProject(db, subject.thread);
  const other = { ...subject, thread: sibling };
  configure(subject.parent, false, true);
  expect(await stillVisible(subject, [legacy], visible, db)).toBe(true);
  expect(await stillVisible(other, [legacy], visible, db)).toBe(false);
  const shared = await approved(
    db,
    { ...subject, source: peer },
    "We decided to add a second soldering kit.",
  );
  expect(await stillVisible(other, [shared], visible, db)).toBe(true);
  const preference = await approved(
    db,
    { ...subject, source: sibling },
    "Remember I prefer short workshop instructions.",
  );
  expect(await stillVisible(other, [preference], visible, db)).toBe(true);
  expect(await stillVisible({ ...other, organizer: false }, [shared], visible, db)).toBe(false);
  configure(subject.parent);
  expect(await stillVisible(other, [shared], visible, db)).toBe(true);
  expect(await stillVisible(subject, [legacy], visible, db)).toBe(true);
});
