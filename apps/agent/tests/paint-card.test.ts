/** @fileoverview Exercise the delayed Discord responses that can outlive a review or a gateway lease. */

import { expect, test } from "bun:test";

import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";

import { providerReview } from "../agent/lib/providers/review.ts";
import {
  closedCard,
  paintRecord,
  pendingCard,
  repaint,
  reviewCard,
  type PaintEvent,
  type PaintRecord,
} from "../gateway/paint.ts";
import type { Approval } from "../lib/wire.ts";

const ticket: Approval = {
  id: "abcd".repeat(16),
  expiresAt: 2_000_000_000_000,
  review: "requester",
  text: "Save this decision?\n@everyone uses **Project X**.",
};
const messageId = "123456789123456789";
const original = pendingCard(ticket.id);

test("the approval preview preserves joined emoji and tabs", () => {
  const content = "Come build 🧑‍💻\tFriday";
  const card = reviewCard({ ...ticket, text: "Announce\n" + content });
  expect(JSON.stringify(card.components)).toContain(JSON.stringify("> " + content));
});

function move(card: PaintRecord, event: PaintEvent) {
  const next = repaint(card, event);
  expect(paintRecord.safeParse(next).success).toBe(true);
  return next;
}

const claim = { type: "claim", now: 100, claim: "first" } as const;
const ack = { type: "ack", now: 200, claim: claim.claim, messageId } as const;
const close = { type: "close" } as const;

test("one compact card binds the action and both choices to the original nonce", () => {
  const card = reviewCard(ticket);
  expect(card.flags).toBe(MessageFlags.IsComponentsV2);
  expect(card.content).toBeUndefined();
  expect(card.allowedMentions).toEqual({ parse: [], repliedUser: false });
  expect(card.enforceNonce).toBe(true);
  expect(card.nonce).toBe("a" + ticket.id.slice(0, 24));
  expect(card).toEqual(reviewCard(ticket));
  expect(card.components).toEqual([
    {
      type: ComponentType.Container,
      components: [
        { type: ComponentType.TextDisplay, content: "Allow Wack Hacker to save this decision?" },
        { type: ComponentType.TextDisplay, content: "> @everyone uses \\*\\*Project X\\*\\*." },
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              style: ButtonStyle.Secondary,
              label: "Cancel",
              custom_id: "wack:" + ticket.id + ":deny",
            },
            {
              type: ComponentType.Button,
              style: ButtonStyle.Success,
              label: "Approve",
              custom_id: "wack:" + ticket.id + ":approve",
            },
          ],
        },
      ],
    },
  ]);
  const second = reviewCard({
    ...ticket,
    review: "second-party",
    text: "Requires a second admin.\nGrant <@&" + messageId + "> to <@" + messageId + ">",
  });
  expect(JSON.stringify(second.components)).toContain("Requires a second admin.");
  const cancelled = closedCard("Save this decision", { actor: messageId, decision: "deny" });
  expect(cancelled).toMatchObject({
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: card.allowedMentions,
    attachments: [],
    components: [
      {
        type: ComponentType.Container,
        accent_color: 0xda373c,
        components: [
          {
            type: ComponentType.TextDisplay,
            content: "Save this decision · Cancelled by <@" + messageId + ">",
          },
        ],
      },
    ],
  });
  expect(JSON.stringify(closedCard("Save this decision", "Expired"))).not.toContain("by <@");
});

test("provider previews name the target, preserve consequences and redact credentials", () => {
  const data = { title: "Hack Night 7.8", send: true, token: "hidden" };
  const text = providerReview({ domain: "cms", name: "updateEvents" }, { data }, true);
  expect(text).toStartWith(
    "Update **Hack Night 7.8** in the CMS\nThis can email event subscribers.",
  );
  expect(text).not.toContain("hidden");
  expect(data.title).toBe("Hack Night 7.8");
  const message = providerReview(
    { domain: "discord", name: "edit_message" },
    { channel_id: messageId, message_id: messageId, content: "Meet at BIDC." },
    false,
  );
  expect(message).toContain("[this message](https://discord.com/channels/");
  expect(message).toEndWith(" in <#" + messageId + ">\nMeet at BIDC.");
});

test("a quoted change cannot conceal characters or impersonate a decision", () => {
  const text =
    "Change the topic\n```\n@everyone **APPROVED** \u202e\u{e0001} [click](https://example.org)";
  const card = reviewCard({ ...ticket, text });
  const output = JSON.stringify(card.components);
  expect(output).not.toContain("```");
  expect(output).not.toContain("**APPROVED**");
  expect(output).toContain("u202e");
  expect(output).toContain("udb40");
  expect(output).not.toContain("\u202e");
});

test("a full topic comparison fits inside the card and longer changes stay reviewable", () => {
  const text =
    "Replace the topic\n\nCurrent topic\n" +
    "A".repeat(1024) +
    "\n\nNew topic\n" +
    "B".repeat(1024);
  const card = reviewCard({ ...ticket, text });
  expect(card.files).toBeUndefined();
  expect(JSON.stringify(card.components)).toContain("A".repeat(1024));
  expect(JSON.stringify(card.components)).toContain("B".repeat(1024));
  const details = "C".repeat(4200);
  const long = reviewCard({ ...ticket, text: "Change the post\n" + details });
  expect(long.files).toEqual([{ name: "review.txt", attachment: Buffer.from(details) }]);
  expect(JSON.stringify(long.components)).toContain("attachment://review.txt");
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

test("a long email keeps the envelope in the card and the entire draft in the review file", () => {
  const email = {
    to: ["contact@example.org"],
    subject: "Workshop",
    text: "Schedule. ".repeat(490),
  };
  const text = providerReview({ domain: "resend", name: "send-email" }, email, false);
  const card = reviewCard({ ...ticket, text });
  const preview = JSON.stringify(card.components);
  expect(preview).toContain("contact@example.org");
  expect(preview).toContain("Workshop");
  expect(card.files).toEqual([
    { name: "review.txt", attachment: Buffer.from(text.slice(text.indexOf("\n")).trim()) },
  ]);
});
