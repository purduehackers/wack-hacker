import { z } from "zod";

import values from "./wire-values.json" with { type: "json" };

/** An explicit JSON null clears a field when omission would retain the old value. */
export const wireNull = values.absent;

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/u);
export const subject = z.strictObject({
  source: snowflake,
  owner: snowflake,
  parent: snowflake,
  thread: snowflake,
  organizer: z.boolean(),
});
export type Subject = z.output<typeof subject>;

export const operation = z.discriminatedUnion("action", [
  subject.extend({ action: z.literal("start"), text: z.string().min(1).max(6000) }),
  subject.extend({ action: z.literal("read"), session: z.string().min(1).max(256) }),
  subject.extend({
    action: z.literal("stop"),
    session: z.string().min(1).max(256),
    turn: z.string().min(1).max(256),
  }),
]);
export const response = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pending"), session: z.string(), turn: z.string().optional() }),
  z.strictObject({ kind: z.literal("answer"), text: z.string().min(1) }),
  z.strictObject({ kind: z.literal("lost") }),
]);

/** A change of access or speaker starts a separate context, even in the same thread. */
export function address(s: Subject): string {
  return [s.parent, s.thread, s.owner, s.organizer ? "organizer" : "public"].join("/");
}
