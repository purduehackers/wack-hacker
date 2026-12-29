/** @fileoverview Only a live, approved, source-authored commitment can trigger a reminder. */
import { expect, test } from "bun:test";

import { panic } from "better-result";

import { capture } from "../../agent/lib/memory/capture.ts";
import {
  deadlineEntry,
  commitmentContent,
  dueCommitments,
} from "../../agent/lib/memory/commitments.ts";
import { review, reviewProposal, revokeSource } from "../../agent/lib/memory/store.ts";
import { configure, fixture } from "./fixture.ts";

const visible = async () => true;
const windowMs = 30 * 60_000;
const text = "I will bring **soldering kits** and [notes](https://example.org/notes)";

async function pending() {
  const { db, subject } = await fixture();
  const dueAt = Math.floor(Date.now() / 1000) * 1000 + 600_000;
  const request = text + " by <t:" + dueAt / 1000 + ":R>.";
  const ref = await capture(
    subject,
    { request, channel: subject.thread, proposedKind: "commitment", outcome: "Proposed." },
    db,
  );
  if (!ref) return panic("Missing commitment");
  const card = await reviewProposal(subject, ref, db);
  if (!card) return panic("Missing commitment proposal");
  return { db, subject, card, dueAt, key: card.id + ":" + (card.revision + 1) };
}

test("a deadline requires an unambiguous timestamp before expiry", () => {
  const id = crypto.randomUUID();
  const at = Date.now() + 600_000;
  const stamp = new Date(at).toISOString();
  const expires = at + windowMs;
  for (const date of [
    "Friday",
    stamp.slice(0, -1),
    stamp + " by " + stamp,
    "2027-02-30T12:00:00Z",
    "<t:1000000000>",
  ]) {
    expect(deadlineEntry(id, "commitment", text + " by " + date, expires)).toEqual([]);
  }
  expect(deadlineEntry(id, "decision", text + " by " + stamp, expires)).toEqual([]);
  expect(deadlineEntry(id, "commitment", text + " by " + stamp, at)).toEqual([]);
  expect(deadlineEntry(id, "commitment", text + " by " + stamp, expires)).toHaveLength(1);
});

test("approved commitments wait for their exact deadline and revalidate before disclosure", async () => {
  const { db, subject, card, dueAt, key } = await pending();
  expect(await dueCommitments(db, dueAt, visible)).toEqual([]);
  expect(await review(subject, card, "approve", db)).toBe(true);
  expect(await dueCommitments(db, dueAt - 1, visible)).toEqual([]);
  expect(await dueCommitments(db, dueAt, visible)).toEqual([
    {
      key,
      destinationId: subject.parent,
      speakerId: subject.owner,
      scheduledAt: dueAt,
    },
  ]);
  const result = await commitmentContent(db, key, dueAt, visible);
  expect(result?.threadId).toBe(subject.thread);
  expect(result?.text).toContain("soldering kits");
  expect(result?.text).not.toMatch(/<t:|@|https|\*/u);
  expect(await commitmentContent(db, key, dueAt, async () => false)).toBeUndefined();
  expect(await commitmentContent(db, key, dueAt + windowMs, visible)).toBeUndefined();
  expect(await commitmentContent(db, "", dueAt, visible)).toBeUndefined();
  expect(await review(subject, { id: card.id, revision: 1 }, "dispute", db)).toBe(true);
  expect(await commitmentContent(db, key, dueAt, visible)).toBeUndefined();
  expect(await review(subject, { id: card.id, revision: 2 }, "resolve", db)).toBe(true);
  expect(await commitmentContent(db, key, dueAt, visible)).toBeUndefined();
  expect(await commitmentContent(db, card.id + ":3", dueAt, visible)).toBeDefined();
  configure(subject.parent, true);
  expect(await dueCommitments(db, dueAt, visible)).toEqual([]);
});

test("a source revoked during dispatch cannot be restated", async () => {
  const { db, subject, card, dueAt, key } = await pending();
  expect(await review(subject, card, "approve", db)).toBe(true);
  expect(
    await commitmentContent(db, key, dueAt, async () => {
      await revokeSource(subject.source, db);
      return true;
    }),
  ).toBeUndefined();
});
