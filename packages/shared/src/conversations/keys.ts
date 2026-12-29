/** @fileoverview Redis keys and index members for conversation queues, deliveries and renders. */

import { z } from "zod";

/**
 * Validate only on read. The inspection CLI must still build lookup keys for
 * malformed IDs that operators supply.
 */
const queueMemberSchema = z.stringFormat("queue-member", /^k:\d{17,20}$/u);
const renderMemberSchema = z.stringFormat("render-member", /^r:[0-9a-f-]{36}$/iu);

export const QUEUE_INDEX_KEY = "agent:queues";
export const AGENT_READY_SET_KEY = "agent:ready";
export const AGENT_RENDER_READY_SET_KEY = "agent:render-ready";
export const AGENT_RENDER_WATCH_KEY = "agent:render-watch";
export const AGENT_CANCEL_READY_SET_KEY = "agent:cancel-ready";

/** Keep the cancellation command with the dispatch whose turn it targets. */
export function taskControlKey(dispatchId: string): string {
  return `agent:task-control:${dispatchId}`;
}

/** The FIFO queue for messages that await a turn in this conversation. */
export function pendingKey(continuationKey: string): string {
  return `pending:${continuationKey}`;
}

/** A separate queue protects new messages while a reset clears old work. */
export function resetPendingKey(continuationKey: string): string {
  return `agent:reset-pending:${continuationKey}`;
}

/** The enqueue script checks this set to deduplicate incoming messages. */
export function seenKey(continuationKey: string): string {
  return `agent:seen:${continuationKey}`;
}

/** Each conversation can have only one active delivery and its leases. */
export function activeKey(continuationKey: string): string {
  return `agent:active:${continuationKey}`;
}

/** Only the owner of this barrier can commit the reset. */
export function resetKey(continuationKey: string): string {
  return `agent:reset:${continuationKey}`;
}

/** Each delivery can delegate to a different child session. */
export function subagentKey(dispatchId: string): string {
  return `agent:subagent:${dispatchId}`;
}

/** The bot reads this marker to reconcile a parked turn. */
export function parkedKey(continuationKey: string): string {
  return `agent:parked:${continuationKey}`;
}

/** The queue and ready sets share the same conversation prefix. */
export function queueMember(continuationKey: string): string {
  return `k:${continuationKey}`;
}

/** Ignore malformed index entries so the sweep can visit the remaining queues. */
export function continuationKeyFromQueueMember(member: unknown): string | undefined {
  return queueMemberSchema.safeParse(member).data?.slice(2);
}

/** The target pins the Discord destination for the life of a delivery. */
export function renderTargetKey(dispatchId: string): string {
  return `agent:render-target:${dispatchId}`;
}

/** The latest revision that the agent wants Discord to display. */
export function renderIntentKey(dispatchId: string): string {
  return `agent:render-intent:${dispatchId}`;
}

/** The last Discord state that the renderer recorded for this dispatch. */
export function renderProjectionKey(dispatchId: string): string {
  return `agent:render-projection:${dispatchId}`;
}

/** A single lease prevents concurrent renderers from editing the same messages. */
export function renderClaimKey(dispatchId: string): string {
  return `agent:render-claim:${dispatchId}`;
}

/** Force repaint after lease loss, including one-way finalization for pending content edits. */
export function renderRepaintKey(dispatchId: string): string {
  return `agent:render-repaint:${dispatchId}`;
}

/** Legacy watch hash. A new worker consumes it on the first recovery claim. */
export function renderWatchKey(dispatchId: string): string {
  return `agent:render-watch:${dispatchId}`;
}

/** The current Discord mutation, registered before the worker submits it. */
export function renderWritesKey(dispatchId: string): string {
  return `agent:render-writes:${dispatchId}`;
}

/** Delivery completion requires a terminal render outcome. */
export function renderOutcomeKey(dispatchId: string): string {
  return `agent:render-outcome:${dispatchId}`;
}

/** The render queue tracks dispatches independently of conversation queues. */
export function renderMember(dispatchId: string): string {
  return `r:${dispatchId}`;
}

/** Only valid render index entries identify work for the renderer. */
export function dispatchIdFromRenderMember(member: unknown): string | undefined {
  return renderMemberSchema.safeParse(member).data?.slice(2);
}

/** A claim allows only the first answer to a question at a given revision. */
export function hitlClaimKey(dispatchId: string): string {
  return `agent:hitl-claim:${dispatchId}`;
}

/** Discord retries share the receipt for the original interaction. */
export function interactionReceiptKey(interactionId: string): string {
  return `agent:interaction-receipt:${interactionId}`;
}

/** One dispatch can request several independent authorizations. */
export function authorizationChallengeKey(dispatchId: string, authorizationId: string): string {
  return `agent:authorization:${dispatchId}:${authorizationId}`;
}

/** The index lists outstanding challenges without a Redis key scan. */
export function authorizationIndexKey(dispatchId: string): string {
  return `agent:authorization-index:${dispatchId}`;
}

/** Retries share a receipt, but each occurrence of a schedule gets its own. */
export function scheduledFireReceiptKey(occurrenceId: string): string {
  return `agent:scheduled-fire:${occurrenceId}`;
}

/** Idle conversations keep their original deployment after turn records expire. */
export function executionKey(continuationKey: string): string {
  return `agent:execution:${continuationKey}`;
}

/** Delayed artifact downloads must still reach the dispatch owner after a reset. */
export function dispatchExecutionKey(dispatchId: string): string {
  return `agent:dispatch-execution:${dispatchId}`;
}
