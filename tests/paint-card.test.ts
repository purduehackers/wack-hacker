/** @fileoverview Exercise the delayed Discord responses that can outlive a review or a gateway lease. */
import { expect, test } from "bun:test";

import { ButtonStyle, ComponentType } from "discord.js";

import {
  closedCard,
  paintRecord,
  pendingCard,
  repaint,
  reviewCard,
  type PaintEvent,
  type PaintRecord,
} from "../gateway/paint.ts";
import type { Approval } from "../shared/wire.ts";

const ticket: Approval = {
  id: "abcd".repeat(16),
  expiresAt: 2_000_000_000_000,
  review: "requester",
  text: "Save this decision?\n@everyone uses **Project X**.",
};
const messageId = "123456789123456789";
const original = pendingCard(ticket.id);

function move(card: PaintRecord, event: PaintEvent) {
  const next = repaint(card, event);
  expect(paintRecord.safeParse(next).success).toBe(true);
  return next;
}

const claim = { type: "claim", now: 100, claim: "first" } as const;
const ack = { type: "ack", now: 200, claim: claim.claim, messageId } as const;
const close = { type: "close" } as const;

test("the approval nonce and controls are stable, opaque and separate from replies", () => {
  const card = reviewCard(ticket);
  expect(card.content).toContain("\n```\n" + ticket.text + "\n```");
  expect(card.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(card.enforceNonce).toBe(true);
  expect(card.nonce).toBe("a" + ticket.id.slice(0, 24));
  expect(card).toEqual(reviewCard(ticket));
  expect(card.components).toEqual([
    {
      type: ComponentType.ActionRow,
      components: [
        {
          type: ComponentType.Button,
          style: ButtonStyle.Success,
          label: "Approve",
          custom_id: "wack:" + ticket.id + ":approve",
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Deny",
          custom_id: "wack:" + ticket.id + ":deny",
        },
      ],
    },
  ]);
  expect(reviewCard({ ...ticket, review: "second-party" }).content).toContain("Second organizer");
  expect(closedCard()).toMatchObject({ components: [], attachments: [] });
});

test("hostile formatting cannot escape the quoted proposal or conceal characters", () => {
  const text = "trick\n```\n@everyone **APPROVED** \u202e\u{e0001} [click](https://example.org)";
  const card = reviewCard({ ...ticket, text });
  expect(card.content?.split("```")).toHaveLength(3);
  expect(card.content).toContain("JSON string");
  expect(card.content).toContain("\\u0060\\u0060\\u0060");
  expect(card.content).toContain("\\u202e\\udb40\\udc01");
  expect(card.content).not.toContain("\u202e");
  const oversized = reviewCard({ ...ticket, text: "`".repeat(900) });
  expect(oversized.content).toContain("JSON string");
  expect(oversized.files).toEqual([
    { name: "review.json", attachment: Buffer.from('"' + "\\u0060".repeat(900) + '"') },
  ]);
});

test("a long topic comparison preserves the entire before and after text", () => {
  const text =
    "Replace the topic\n\nCurrent topic\n" +
    "A".repeat(1024) +
    "\n\nNew topic\n" +
    "B".repeat(1024);
  const card = reviewCard({ ...ticket, text });
  expect(card.files).toEqual([{ name: "review.txt", attachment: Buffer.from(text) }]);
  expect(card.content).not.toContain("JSON string");
});

test("a replacement gateway reclaims stale attempts without extending the nonce window", () => {
  const first = move(original, claim);
  expect(move(first, { ...claim, claim: "new", now: 15_099 })).toBe(first);
  const next = move(first, { ...claim, claim: "new", now: 15_100 });
  expect(next).toMatchObject({ phase: "claimed", claim: "new", attempt: 100 });
  expect(move(next, { ...ack, now: 15_101 })).toBe(next);
  expect(move(next, { ...ack, claim: "new", now: 15_099 })).toBe(next);
  expect(move(next, { type: "release", claim: "first" })).toBe(next);
  expect(move(next, { ...ack, claim: "new", now: 90_099 }).phase).toBe("applied");
  const expired = move(next, { ...ack, claim: "new", now: 90_100 });
  expect(expired.phase).toBe("uncertain");
  expect(move(expired, { ...claim, claim: "retry", now: 90_101 })).toBe(expired);
  const released = move(next, { type: "release", claim: "new" });
  expect(released).toMatchObject({ phase: "pending", attempt: 100 });
  expect(move(next, { type: "release", claim: "new", now: 90_100 }).phase).toBe("uncertain");
  expect(move(released, { ...claim, now: 90_100 }).phase).toBe("uncertain");
});

test("a delayed renderer cannot reapply the open card or edit a different message", () => {
  const open = move(move(original, claim), ack);
  expect(open).toMatchObject({ phase: "applied", appliedRevision: 1, terminal: false, messageId });
  const closing = move(open, close);
  expect(closing).toMatchObject({ phase: "pending", desiredRevision: 2, terminal: true });
  expect(move(closing, ack)).toBe(closing);
  const editing = move(closing, { ...claim, claim: "edit", now: 150_000 });
  expect(move(editing, { ...ack, claim: "edit", messageId: messageId + "1", now: 150_001 })).toBe(
    editing,
  );
  const done = move(editing, { ...ack, claim: "edit", now: 150_001 });
  expect(done).toMatchObject({ phase: "applied", appliedRevision: 2, terminal: true, messageId });
  expect(move(done, close)).toBe(done);
  expect(move(done, claim)).toBe(done);
  expect(move(done, ack)).toBe(done);
});

test("a superseded approval cannot send again after a lost acknowledgement", () => {
  expect(move(original, close).phase).toBe("discarded");
  const first = move(original, claim);
  expect(move(first, { type: "discard", claim: claim.claim }).phase).toBe("discarded");
  const closed = move(first, close);
  expect(closed).toMatchObject({ terminal: true, phase: "uncertain", appliedRevision: 0 });
  expect(move(closed, ack)).toBe(closed);
  expect(move(closed, { ...claim, now: 25_000, claim: "retry" })).toBe(closed);
});

test("invalid persisted records cannot reopen a terminal review", () => {
  expect(paintRecord.safeParse({ ...original, terminal: true }).success).toBe(false);
  expect(paintRecord.safeParse({ ...original, phase: "claimed" }).success).toBe(false);
  expect(paintRecord.safeParse({ ...original, phase: "applied" }).success).toBe(false);
  expect(paintRecord.safeParse({ ...original, messageId }).success).toBe(false);
  expect(paintRecord.safeParse({ ...original, targetId: "fake" }).success).toBe(false);
});
