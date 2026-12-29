/** @fileoverview Final replies and revisioned review cards share the Discord writer. */
import {
  ButtonStyle,
  ComponentType,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import { z } from "zod";

import { approval as proposal, type Approval, subject } from "../shared/wire.ts";

/** Discord only enforces nonce uniqueness for a few minutes. Reconcile older attempts manually. */
export function retryable(firstAttempt: number, now: number): boolean {
  return now >= firstAttempt && now - firstAttempt < 90_000;
}

const discordReceipt =
  /[(*`"]{0,6}(?:\b(?:provider[ _-]?)?receipt(?:[ _-]?id)?[*`":= \t]*)?\bdiscord:(?:(?:message|audit):\d{17,20}|(?:topic|grant:\d{17,20}):\d{17,20}:[a-f0-9]{64})\b[)*`"]{0,6}\.?/giu;
const actionReceipt =
  /[(*`"]{0,6}\b(?:provider[ _-]?)?receipt(?:[ _-]?id)?[*`":= \t]*(?:[a-f0-9]{64}|[a-f0-9]{32}:\d{1,10})\b[)*`"]{0,6}\.?/giu;

/** Replies queued before a deployment may still contain a bare provider receipt. */
function answerBody(text: string) {
  const body = text.replaceAll(discordReceipt, "").replaceAll(actionReceipt, "");
  if (body === text) return text;
  return body.trim() || "Ask for status to check the result.";
}

/** A long result stays complete, including any code fences and source URLs. */
export function paint(answer: string, source: string, replyHere: boolean): MessageCreateOptions {
  const text = answerBody(answer);
  const options: MessageCreateOptions = {
    allowedMentions: { parse: [], repliedUser: false },
    nonce: source,
    enforceNonce: true,
  };
  if (replyHere) options.reply = { messageReference: source, failIfNotExists: true };
  if (text.length <= 2000) options.content = text;
  else {
    options.content = "I put the full answer in the attached file.";
    options.files = [{ name: "wack.md", attachment: Buffer.from(text) }];
  }
  return options;
}

const messageId = subject.shape.source;

/** One approval owns one Discord message. Only the second revision removes its controls. */
export const paintRecord = z
  .strictObject({
    targetId: proposal.shape.id,
    desiredRevision: z.literal([1, 2]),
    appliedRevision: z.literal([0, 1, 2]),
    messageId: messageId.optional(),
    terminal: z.boolean(),
    phase: z.enum(["pending", "claimed", "applied", "discarded", "uncertain"]),
    attempt: z.int().nonnegative().optional(),
    claim: z.string().min(1).max(128).optional(),
    claimedAt: z.int().nonnegative().optional(),
  })
  .refine(
    (row) =>
      row.terminal === (row.desiredRevision === 2) &&
      row.appliedRevision <= row.desiredRevision &&
      (row.phase === "applied") === (row.appliedRevision === row.desiredRevision) &&
      (row.messageId === undefined) === (row.appliedRevision === 0) &&
      (row.phase === "claimed") === !!row.claim &&
      (row.phase === "claimed") === (row.claimedAt !== undefined) &&
      (row.claimedAt === undefined ||
        (row.attempt !== undefined && retryable(row.attempt, row.claimedAt))) &&
      (!row.terminal || !!row.messageId || row.phase === "discarded" || row.phase === "uncertain"),
    { path: ["phase"], message: "Inconsistent review card state" },
  );
export type PaintRecord = z.output<typeof paintRecord>;
export type PaintEvent =
  | { type: "close" }
  | { type: "claim"; claim: string; now: number }
  | { type: "ack"; claim: string; now: number; messageId: string }
  | { type: "release"; claim: string; now?: number }
  | { type: "discard"; claim: string };

/** A new approval needs its own nonce even when the Discord task has not changed. */
export function pendingCard(targetId: string): PaintRecord {
  return { targetId, phase: "pending", desiredRevision: 1, appliedRevision: 0, terminal: false };
}

function relinquish(row: PaintRecord, phase: PaintRecord["phase"]): PaintRecord {
  const copy = { ...row, phase };
  delete copy.claim;
  delete copy.claimedAt;
  return copy;
}

function close(row: PaintRecord): PaintRecord {
  if (row.terminal) return row;
  const { attempt, ...rest } = row;
  const phase = row.messageId ? "pending" : attempt === undefined ? "discarded" : "uncertain";
  return { ...relinquish(rest, phase), desiredRevision: 2, terminal: true };
}

/** A worker can resume an abandoned claim. Its first attempt still bounds all retries. */
function claimCard(row: PaintRecord, claim: string, at: number): PaintRecord {
  const attempt = row.attempt ?? at;
  if (!retryable(attempt, at)) return relinquish(row, "uncertain");
  if (row.claim === claim || (row.claimedAt !== undefined && at - row.claimedAt < 15_000))
    return row;
  return { ...row, phase: "claimed", attempt, claim, claimedAt: at };
}

/** Persist by compare-and-swap before each Discord write and again on acknowledgement. */
export function repaint(row: PaintRecord, event: PaintEvent): PaintRecord {
  if (row.phase === "uncertain" || row.phase === "discarded") return row;
  if (event.type === "close") return close(row);
  if (row.phase === "applied") return row;
  if (event.type === "claim") return claimCard(row, event.claim, event.now);
  if (row.phase !== "claimed" || row.claim !== event.claim) return row;
  if (event.type === "discard") return relinquish(row, "discarded");
  if (event.type === "release") {
    if (
      event.now !== undefined &&
      (row.attempt === undefined || !retryable(row.attempt, event.now))
    )
      return relinquish(row, "uncertain");
    return relinquish(row, "pending");
  }
  if (
    row.claimedAt === undefined ||
    event.now < row.claimedAt ||
    !messageId.safeParse(event.messageId).success ||
    (row.messageId && row.messageId !== event.messageId)
  )
    return row;
  if (row.attempt === undefined || !retryable(row.attempt, event.now))
    return relinquish(row, "uncertain");
  return {
    ...relinquish(row, "applied"),
    appliedRevision: row.desiredRevision,
    messageId: event.messageId,
  };
}

/** A hostile value must not escape the quote or hide a change behind a text direction mark. */
function preview(text: string) {
  if (!/```|[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", ""))) return text;
  return JSON.stringify(text).replaceAll(/[`\p{Cc}\p{Cf}]/gu, (value) =>
    value
      .split("")
      .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join(""),
  );
}

/** The nonce and both component IDs name only an opaque server-side proposal. */
export function reviewCard(approval: Approval): MessageCreateOptions {
  const who = approval.review === "requester" ? "Requester" : "Second organizer";
  const title = `${who} approval needed by <t:${Math.floor(approval.expiresAt / 1000)}:T>.`;
  const quoted = preview(approval.text);
  const options: MessageCreateOptions = {
    allowedMentions: { parse: [], repliedUser: false },
    nonce: "a" + approval.id.slice(0, 24),
    enforceNonce: true,
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Success,
            label: "Approve",
            custom_id: "wack:" + approval.id + ":approve",
          },
          {
            type: ComponentType.Button,
            style: ButtonStyle.Secondary,
            label: "Deny",
            custom_id: "wack:" + approval.id + ":deny",
          },
        ],
      },
    ],
  };
  const format = quoted === approval.text ? "" : " Text shown as a JSON string.";
  const content = title + format + "\n```\n" + quoted + "\n```";
  if (content.length <= 2000) options.content = content;
  else {
    options.content = title + format + " Review the full text in the attachment.";
    const name = format ? "review.json" : "review.txt";
    options.files = [{ name, attachment: Buffer.from(quoted) }];
  }
  return options;
}

/** Closed buttons cannot receive a new decision. A decision alone cannot confirm execution. */
export function closedCard(): MessageEditOptions {
  return {
    content: "This review is closed.",
    allowedMentions: { parse: [], repliedUser: false },
    components: [],
    attachments: [],
  };
}
