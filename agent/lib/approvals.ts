/** @fileoverview Only trusted tool adapters supply call coordinates and risk. Never persist the payload. */
import { createHash } from "node:crypto";

import { z, json } from "zod";

import { discordId as actor } from "../../shared/policy.ts";

const identifier = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const rule = z.object({
  provider: identifier,
  tool: identifier,
  risk: z.enum(["write", "communication", "high-impact"]),
});
const coordinates = rule.extend({
  sessionId: identifier,
  turnId: identifier,
  callId: identifier,
  interactionId: identifier,
  principalId: actor,
  destination: identifier,
  revision: z.int().nonnegative(),
  expiresAt: z.int().positive(),
});

const receipt = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/u);
const verified = z.strictObject({ status: z.literal("confirmed"), providerReceipt: receipt });
export const settlement = z.union([verified, z.strictObject({ status: z.literal("failed") })]);
export const action = coordinates.extend({
  id: digest,
  fingerprint: digest,
  argumentHash: digest,
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  approverId: actor.nullish().transform((id) => id ?? undefined),
  providerReceipt: receipt.nullish().transform((id) => id ?? undefined),
  status: z.enum([
    "pending",
    "denied",
    "authorized",
    "expired",
    "invalidated",
    "executing",
    "confirmed",
    "failed",
    "unknown",
  ]),
});
export type ActionRequest = z.input<typeof request>;
export type ActionRule = z.output<typeof rule>;
export type ActionRecord = z.output<typeof action>;
export type Approval = Pick<ActionRecord, "principalId" | "risk">;
export type Call = Pick<ActionRecord, "sessionId" | "turnId" | "callId">;
export type Recheck = (principalId: string) => Promise<boolean>;

export const approvalLifetimeMs = 15 * 60_000;

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** A retry in a different worker has the same identity, even if its arguments changed. */
export function actionId(call: Call) {
  return hash(JSON.stringify(["wack-action-v1", call.sessionId, call.turnId, call.callId]));
}

/** Preserve array order and all JSON keys, independent of object insertion order. */
function canonical(value: z.JSONType): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!(value instanceof Object)) return JSON.stringify(value);
  const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return (
    "{" + fields.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}"
  );
}

/** Check all stored coordinates before trusting a recovered receipt. */
export function matches(record: ActionRecord) {
  const scope = coordinates.safeParse(record);
  if (!scope.success || actionId(record) !== record.id) return false;
  return (
    hash(canonical({ ...scope.data, argumentHash: record.argumentHash })) === record.fingerprint
  );
}

// Preserve every provider key. A normal Zod object copy can discard a JSON key named "__proto__".
const payload = json();
const argsSchema = z.custom<z.JSONType>((input) => payload.safeParse(input).success);

/** Bind all trusted coordinates to the effective request after provider-specific validation. */
export const request = coordinates.extend({ args: argsSchema }).transform(({ args, ...scope }) => {
  const argumentHash = hash(canonical(args));
  const fingerprint = hash(canonical({ ...scope, argumentHash }));
  return { ...scope, argumentHash, fingerprint, id: actionId(scope) };
});

/** Only a different authorized member may approve a high-impact operation. */
export function mayDecide(record: Approval, actorId: string) {
  return (
    actor.safeParse(actorId).success &&
    (record.risk === "high-impact"
      ? actorId !== record.principalId
      : actorId === record.principalId)
  );
}
