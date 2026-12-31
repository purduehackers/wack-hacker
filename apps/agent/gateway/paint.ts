/** @fileoverview Final replies and revisioned review cards share the Discord writer. */

import { retryable } from "@wack/discord/nonce.ts";
import {
  type APIContainerComponent,
  ButtonStyle,
  ComponentType,
  escapeMarkdown,
  MessageFlags,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import { z } from "zod";

import { approval as proposal, type Approval, type Decision, subject } from "../lib/wire.ts";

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
    const [opening] = text.split("\n\n", 1);
    options.content =
      opening && opening.length <= 2000 ? opening : "I put the full answer in the attached file.";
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

/** Show control characters literally so pasted text cannot reverse or hide a change. */
function visible(text: string) {
  return text.replaceAll(/[\p{Cc}\p{Cf}]/gu, (value) =>
    value === "\n" || value === "\t" || value === "\u200d"
      ? value
      : value
          .split("")
          .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
          .join(""),
  );
}

/** The first line names the action. Only this short label survives on the receipt. */
export function reviewCopy(request: Approval) {
  const lines = request.text.split("\n");
  const reviewer =
    request.review === "second-party"
      ? lines[0]?.startsWith("Requires a second ")
        ? lines.shift()
        : "Requires a second reviewer."
      : undefined;
  const title = visible(lines[0] ?? "").replace(/[?.]$/u, "");
  const named = title && title.length <= 300 && !title.includes("`");
  if (named) lines.shift();
  return {
    action: named ? title : "Make this change",
    details: lines.join("\n").trim(),
    reviewer,
  };
}

/** The nonce and both controls name only the server-side proposal. */
export function reviewCard(approval: Approval, name = "Wack Hacker"): MessageCreateOptions {
  const { action, details, reviewer } = reviewCopy(approval);
  const question =
    "Allow " +
    escapeMarkdown(name) +
    " to " +
    action.replace(/^[A-Z]/u, (first) => first.toLowerCase()) +
    "?";
  const card: APIContainerComponent = {
    type: ComponentType.Container,
    components: [{ type: ComponentType.TextDisplay, content: question }],
  };
  const options: MessageCreateOptions = {
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], repliedUser: false },
    nonce: "a" + approval.id.slice(0, 24),
    enforceNonce: true,
    components: [card],
  };
  if (details) {
    const text = visible(details);
    const content = "> " + escapeMarkdown(text).replaceAll("[", "\\[").replaceAll("\n", "\n> ");
    const available = 3900 - question.length - (reviewer?.length ?? 0);
    if (content.length <= available)
      card.components.push({ type: ComponentType.TextDisplay, content });
    else {
      const lead = content.split("\n> \n", 1)[0];
      if (lead && lead.length <= available)
        card.components.push({ type: ComponentType.TextDisplay, content: lead });
      const file = "review.txt";
      options.files = [{ name: file, attachment: Buffer.from(text) }];
      card.components.push({ type: ComponentType.File, file: { url: "attachment://" + file } });
    }
  }
  if (reviewer)
    card.components.push({ type: ComponentType.TextDisplay, content: "-# " + reviewer });
  card.components.push({
    type: ComponentType.ActionRow,
    components: [
      {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "Cancel",
        custom_id: "wack:" + approval.id + ":deny",
      },
      {
        type: ComponentType.Button,
        style: ButtonStyle.Success,
        label: "Approve",
        custom_id: "wack:" + approval.id + ":approve",
      },
    ],
  });
  return options;
}

type Outcome = Pick<Decision, "actor" | "decision"> | "Expired" | "Withdrawn";

/** Show the reviewer and their choice. Execution requires a separate provider receipt. */
export function closedCard(action: string | undefined, outcome: Outcome): MessageEditOptions {
  const choice = outcome === "Expired" || outcome === "Withdrawn" ? undefined : outcome;
  const approved = choice?.decision === "approve";
  const label =
    outcome === "Expired" || outcome === "Withdrawn"
      ? outcome
      : (approved ? "Approved" : "Cancelled") + " by <@" + outcome.actor + ">";
  const content = (action ?? "Approval") + " · " + label;
  return {
    flags: MessageFlags.IsComponentsV2,
    ...(!action && { content: "" }),
    allowedMentions: { parse: [], repliedUser: false },
    attachments: [],
    components: [
      {
        type: ComponentType.Container,
        ...(choice && { accent_color: approved ? 0x248046 : 0xda373c }),
        components: [{ type: ComponentType.TextDisplay, content }],
      },
    ],
  };
}
