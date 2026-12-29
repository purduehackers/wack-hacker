/**
 * The agent publishes the desired reply. This projection tracks the messages Discord already shows.
 * Message IDs and content hashes let a retry edit the existing messages without duplicates.
 */

import { z } from "zod";

import { contentHash, discordSnowflake } from "../../formats.ts";
import type { DeliveryPayload, RenderTarget } from "../../wire.ts";

export const renderProjectionSchema = z.object({
  artifactHash: contentHash.optional(),
  artifactMessageId: discordSnowflake.optional(),
  attachmentIds: z.array(discordSnowflake).max(10).optional(),
  /** Which embeds, and on which message, the final reply already shows. */
  embedHash: contentHash.optional(),
  embedMessageId: discordSnowflake.optional(),
  anchorMessageId: discordSnowflake.optional(),
  /** Discord confirmed the one-way transition to Components V2. */
  sealed: z.boolean().optional(),
  anchorContentHash: contentHash.optional(),
  /** Advance the nonce after a deletion and keep it stable across retries. */
  anchorGeneration: z.int().nonnegative().optional(),
  /** Preserve the original title once the reply becomes a card. */
  workCard: z.strictObject({ title: z.string().min(1).max(120) }).optional(),
  /**
   * Input requests need their own message. Discord does not notify a person
   * when the bot adds a mention through an edit to the streaming reply.
   */
  hitlMessageId: discordSnowflake.optional(),
  /** Derive a new, stable create nonce after deleting a request message. */
  replacedRequestId: discordSnowflake.optional(),
  hitlContentHash: contentHash.optional(),
  /**
   * The same turn can ask a question and then request approval.
   * Each new request gets a separate message so the earlier answer stays visible.
   */
  hitlRequestKey: z.string().min(1).max(128).optional(),
  /**
   * The bot follows the child stream while the parent waits.
   * Progress belongs here so the bot never overwrites the agent's intent.
   */
  subagentActivity: z.string().min(1).max(200).optional(),
  overflow: z
    .array(z.object({ messageId: discordSnowflake, contentHash: contentHash.optional() }))
    .max(10),
  appliedRevision: z.int().nonnegative(),
});

export type StoredRenderProjection = z.output<typeof renderProjectionSchema>;

/** The writer adds the revision at commit time. */
export type RenderProjection = Omit<StoredRenderProjection, "appliedRevision">;

export const RenderOutcome = {
  Applied: "applied",
  Discarded: "discarded",
} as const;
export type RenderOutcome = (typeof RenderOutcome)[keyof typeof RenderOutcome];

/** Render history is temporary, including records from a lost worker. */
export const RENDER_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Freeze the Discord destination on admission so retries cannot change channels.
 * Thread replies retain the parent channel for authorization checks.
 */
export function renderTargetFor(delivery: DeliveryPayload): RenderTarget {
  const target: RenderTarget = {
    dispatchId: delivery.dispatchId,
    continuationKey: delivery.continuationKey,
    messageId: delivery.messageId,
    channelId: delivery.thread?.id ?? delivery.channel.id,
    authChannelId: delivery.channel.id,
    requesterUserId: delivery.principal.userId,
  };
  if (delivery.thread !== undefined) target.authThreadId = delivery.thread.id;
  if (delivery.anchorMessageId === undefined) target.replyToMessageId = delivery.messageId;
  else target.anchorMessageId = delivery.anchorMessageId;
  return target;
}
