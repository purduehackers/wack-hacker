/** @fileoverview Contract for authenticated Discord turns and their delivery receipts. */
import { z } from "zod";

import { file } from "./attachments.ts";
import { progress } from "./progress.ts";
import values from "./wire-values.json" with { type: "json" };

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
export const amendment = active.extend({
  action: z.literal("amend"),
  actor: snowflake,
  correction: snowflake,
  revision: z.int().nonnegative(),
  text: z.string().trim().min(1).max(2000),
});
export type Amendment = z.output<typeof amendment>;

export const operation = z.discriminatedUnion("action", [
  subject.extend({
    action: z.literal("start"),
    origin: origin.optional(),
    text: z.string().min(1).max(6000),
    evidence: z.string().max(6000).optional(),
    files: z.array(file).max(120).optional(),
  }),
  subject.extend({ action: z.literal("read"), session: z.string().min(1).max(256) }),
  active.extend({ action: z.literal("stop") }),
  amendment,
]);
export const response = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pending"),
    session: z.string(),
    turn: z.string().optional(),
    progress: progress.optional(),
  }),
  z.strictObject({
    kind: z.literal("answer"),
    text: z.string().min(1),
    progress: progress.optional(),
  }),
  z.strictObject({ kind: z.literal("amended"), revision: z.int().positive() }),
  z.strictObject({ kind: z.literal("rejected") }),
  z.strictObject({ kind: z.literal("lost") }),
]);

/** A change of access or speaker starts a separate context, even in the same thread. */
export function address(s: Subject): string {
  return [s.parent, s.thread, s.owner, s.organizer ? "organizer" : "public"].join("/");
}
