/** @fileoverview Contract for authenticated Discord turns and their delivery receipts. */

import values from "@wack/io/wire-values.json" with { type: "json" };
import { z } from "zod";

import { artifacts } from "./artifacts.ts";
import { file } from "./attachments.ts";
import { effect } from "./effects.ts";
import { historySource } from "./history.ts";
import { memoryRef } from "./memory.ts";
import { review } from "./policy.ts";
import { progress } from "./progress.ts";

/** An explicit JSON null clears a field when omission would retain the old value. */
export const wireNull = values.absent;

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/u);
/** Only the gateway supplies Discord coordinates. Names are display text, never credentials. */
export const origin = z.strictObject({
  trigger: z.enum(["mention", "reply", "follow-up"]),
  room: z.enum(["channel", "thread"]),
  channel: snowflake,
  name: z.string().max(200),
  username: z.string().max(100),
  displayName: z.string().max(100).optional(),
  discordRoles: z.array(z.string().max(200)).max(64).optional(),
  localTime: z.string().max(100),
  replyTo: snowflake.optional(),
});
export type Origin = z.output<typeof origin>;

export const subject = z.strictObject({
  source: snowflake,
  owner: snowflake,
  parent: snowflake,
  thread: snowflake,
  organizer: z.boolean(),
});
export type Subject = z.output<typeof subject>;

const active = subject.extend({
  session: z.string().min(1).max(256),
  turn: z.string().min(1).max(256),
});
const stop = active.extend({ action: z.literal("stop"), actor: snowflake.optional() });
export type Stop = z.output<typeof stop>;
export const amendment = active.extend({
  action: z.literal("amend"),
  actor: snowflake,
  correction: snowflake,
  revision: z.int().nonnegative(),
  text: z.string().trim().min(1),
});
export type Amendment = z.output<typeof amendment>;
export const corrections = z.array(
  z.strictObject({ revision: z.int().positive(), text: amendment.shape.text }),
);
export type Corrections = z.output<typeof corrections>;

/** All action details stay in the server record. The button carries only its opaque identifier. */
export const approval = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  text: z.string().min(1).max(100_000),
  review,
  capability: z.enum(["organization.write", "public.create"]).optional(),
  dispatch: effect.optional(),
  expiresAt: z.int().positive(),
});
export type Approval = z.output<typeof approval>;

export const decision = active.extend({
  action: z.literal("respond"),
  actor: snowflake,
  id: approval.shape.id,
  decision: z.enum(["approve", "deny"]),
});
export type Decision = z.output<typeof decision>;

/** Free text can answer one concrete question. Approvals have a separate protocol. */
export const question = z.strictObject({
  id: approval.shape.id,
  text: z.string().min(1).max(2000),
  expiresAt: z.int().positive(),
  history: z.array(historySource).optional(),
  memory: z.array(memoryRef).max(8).optional(),
});
export type Question = z.output<typeof question>;
const questionAnswer = active.extend({
  action: z.literal("answer-question"),
  actor: snowflake,
  id: question.shape.id,
  text: z.string().trim().min(1),
  cancel: z.literal(true).optional(),
});
export type QuestionAnswer = z.output<typeof questionAnswer>;

/** The original source identifies the exact prior turn without exposing its session to Discord. */
export const audit = subject.extend({ action: z.literal("audit"), actor: snowflake });
export type Audit = z.output<typeof audit>;
export const audited = z.strictObject({
  kind: z.literal("audit"),
  source: snowflake,
  effect: z.enum(["announce", "topic", "grant", "revoke"]),
});
export type Audited = z.output<typeof audited>;

export const operation = z.discriminatedUnion("action", [
  subject.extend({
    action: z.literal("start"),
    isolated: z.literal(true).optional(),
    recap: z.literal(true).optional(),
    origin: origin.optional(),
    text: z.string().min(1),
    singleSource: z.boolean().optional(),
    evidence: z.string().max(6000).optional(),
    memory: z.array(memoryRef).max(8).optional(),
    files: z.array(file).max(120).optional(),
  }),
  subject.extend({ action: z.literal("read"), session: z.string().min(1).max(256) }),
  stop,
  active.extend({ action: z.literal("finish") }),
  amendment.extend({ files: z.array(file).optional() }),
  decision,
  questionAnswer.extend({ files: z.array(file).optional() }),
  audit,
]);
export const response = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pending"),
    session: z.string(),
    turn: z.string().optional(),
    approval: approval.optional(),
    corrections: corrections.optional(),
    question: question.optional(),
    progress: progress.optional(),
  }),
  z.strictObject({
    kind: z.literal("answer"),
    artifacts: artifacts.optional(),
    text: z.string().min(1),
    history: z.array(historySource).optional(),
    memory: z.array(memoryRef).max(8).optional(),
    progress: progress.optional(),
  }),
  z.strictObject({ kind: z.literal("amended"), revision: z.int().positive() }),
  audited,
  z.strictObject({ kind: z.literal("rejected"), reason: z.literal("files").optional() }),
  z.strictObject({
    kind: z.literal("lost"),
    reason: z.enum(["session", "worker", "reply", "files", "history", "memory"]).optional(),
  }),
]);

/** A change of access or speaker starts a separate context, even in the same thread. */
export function address(s: Subject, isolated = false): string {
  const base = [s.parent, s.thread, s.owner, s.organizer ? "organizer" : "public"].join("/");
  return isolated ? base + "/" + s.source : base;
}
