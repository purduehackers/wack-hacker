/**
 * Discord can retry a click. The interaction ID lets the bot reuse the first outcome.
 * If the same ID carries a different identity or answer, the bot rejects the conflict.
 */

import { z } from "zod";

import { inputRequestId } from "../../formats.ts";

const identity = {
  dispatchId: z.uuid(),
  renderRevision: z.int().positive(),
  requestId: inputRequestId,
  principalId: z.string().min(1).max(32),
  /** A hash of the answer, so freeform text stays out of a coordination record. */
  responseDigest: z.string().min(1).max(128),
  authChannelId: z.string().min(1).max(32),
  authThreadId: z.string().min(1).max(32).optional(),
};

export const interactionReceiptSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("forwarding"), ...identity }),
  z.object({
    status: z.literal("accepted"),
    ...identity,
    sessionId: z.string().min(1).max(128),
    continuationToken: z.string().min(1),
  }),
]);

export type InteractionReceipt = z.output<typeof interactionReceiptSchema>;

/** The fence, without the outcome — what a claim computes before it knows one. */
export type InteractionIdentity = Omit<
  Extract<InteractionReceipt, { status: "forwarding" }>,
  "status"
>;

/** Receipts outlive any plausible Discord retry, and no longer. */
export const RECEIPT_TTL_SECONDS = 7 * 24 * 60 * 60;
