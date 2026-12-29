/**
 * @fileoverview Handle one inbound conversation request.
 *
 * Each operation advances the queue once. The recovery sweep retries pending
 * deliveries after a timeout or restart.
 */

import type { ConversationStore, Holder } from "@repo/shared/conversations";
import { InvariantViolated, messageOf, tagOf, Transient } from "@repo/shared/errors";
import type { KnownError } from "@repo/shared/errors";
import { sliceText } from "@repo/shared/text";
import { MAX_CONTENT_CHARS, MAX_SCHEDULE_CONTENT_CHARS } from "@repo/shared/wire";
import type {
  MessagePayload,
  ParkedPayload,
  ResetPayload,
  ScheduledFirePayload,
} from "@repo/shared/wire";
import { isPanic, Result } from "better-result";

import type { AgentError } from "../../agent/client.ts";
import { reportPendingRender } from "./render.ts";
import type {
  ConversationAnswer,
  ConversationAnswerResult,
  ConversationFlow,
  ConversationFlowDeps,
  FlowRuntime,
} from "./types.ts";

type AdmissionDeps = Pick<ConversationFlowDeps, "eve" | "store" | "reporter">;

/** Forward at most one delivery. A busy or empty queue needs no immediate action. */
export async function kick(
  deps: AdmissionDeps,
  continuationKey: string,
): Promise<Result<void, AgentError>> {
  const next = await deps.store.delivery.claim(continuationKey);
  if (Result.isError(next)) {
    deps.reporter.captureDefect(next.error, {
      op: "agent.router.claim",
      attributes: { continuationKey },
    });
    // A corrupt queued item can predate this submission. Retrying the new
    // submission cannot repair it and risks a duplicate.
    return Result.ok(undefined);
  }

  const claimed = next.value;
  if (claimed === undefined) return Result.ok(undefined);
  const sent = await deps.eve.sendMessage(claimed.payload);
  if (Result.isOk(sent)) {
    // The Eve confirmation and this acknowledgement cover different crash
    // windows. A fast park can consume the claim before this CAS arrives.
    await deps.store.delivery.confirmSession(
      continuationKey,
      claimed.payload.dispatchId,
      claimed.payload.messageId,
      sent.value.sessionId,
    );
    return Result.ok(undefined);
  }

  deps.reporter.emit({
    op: "agent.router.send",
    status: "error",
    errorTag: tagOf(sent.error),
    errorMessage: sent.error.message,
    attributes: {
      continuationKey,
      messageId: claimed.payload.messageId,
      dispatchId: claimed.payload.dispatchId,
    },
  });
  return sent;
}

/**
 * Respect Discord's smaller content limit when folding two messages.
 * Otherwise the queue can store a payload that the delivery decoder rejects.
 */
function contentLimit(payload: MessagePayload): number {
  return payload.kind === "scheduled" ? MAX_SCHEDULE_CONTENT_CHARS : MAX_CONTENT_CHARS;
}

/** Attach the operation name to failures in durable storage. */
function transient(operation: string) {
  return (cause: unknown): Transient => new Transient({ operation, detail: messageOf(cause) });
}

/**
 * Eve keeps only settled turns in its history. Include the interrupted request
 * in the correction so the next turn can use both.
 */
function coalesce(payload: MessagePayload, superseded: string | undefined): MessagePayload {
  if (superseded === undefined || superseded === "") return payload;
  const available = contentLimit(payload) - payload.content.length - 2;
  if (available <= 0) return payload;
  const prefix = sliceText(superseded, available);
  return prefix === "" ? payload : { ...payload, content: `${prefix}\n\n${payload.content}` };
}

/**
 * Ask the agent to interrupt the previous turn. The queue keeps the correction
 * even if the agent cannot accept the interrupt.
 */
async function steerHolder(
  deps: AdmissionDeps,
  holder: Holder,
  continuationKey: string,
): Promise<void> {
  const steered = await deps.eve.sendSteer({ continuationKey }, holder.dispatchId);
  if (Result.isOk(steered)) return;
  deps.reporter.emit({
    op: "agent.router.steer",
    status: "error",
    errorTag: tagOf(steered.error),
    errorMessage: steered.error.message,
    attributes: { continuationKey, sessionId: holder.sessionId },
  });
}

/** Queue the request before interrupting the active turn so a restart preserves the correction. */
export async function submitMessage(
  runtime: Pick<FlowRuntime, "isStopped"> & { readonly deps: AdmissionDeps },
  payload: MessagePayload,
): Promise<Result<void, AgentError>> {
  const { deps } = runtime;
  // A restarted bot must see the selected deployment before it can recover this queue.
  const prepared = await deps.eve.prepareContinuation({ continuationKey: payload.continuationKey });
  if (Result.isError(prepared)) return prepared;
  const submitted = await Result.tryPromise({
    try: async () => {
      // A lookup after enqueue could select this new turn and cancel it.
      const holder = await deps.store.deliveries.holder(payload.continuationKey);
      const inserted = await deps.store.delivery.enqueue(coalesce(payload, holder?.content));
      if (runtime.isStopped()) return Result.ok(undefined);
      if (inserted && holder !== undefined)
        await steerHolder(deps, holder, payload.continuationKey);
      return kick(deps, payload.continuationKey);
    },
    catch: transient("agent.router.submit"),
  });
  return Result.flatten(submitted);
}

/** Hold the queue behind the reset barrier until the agent confirms the reset. */
export async function resetAndKick(
  runtime: FlowRuntime,
  payload: ResetPayload,
): Promise<Result<void, KnownError>> {
  const { deps } = runtime;
  const owner = await deps.eve.prepareContinuation({ continuationKey: payload.continuationKey });
  if (Result.isError(owner)) return owner;
  const prepared = await Result.tryPromise({
    try: () => deps.store.delivery.beginReset(payload.continuationKey),
    catch: transient("agent.router.begin-reset"),
  });
  if (Result.isError(prepared)) return prepared;

  const resetId = prepared.value;
  // An ambiguous remote result keeps the barrier installed. A later reset reuses
  // the same id and safely finishes or retries the cutover.
  const reset = await deps.eve.sendReset({ ...payload, resetId });
  if (Result.isError(reset)) return reset;

  const committed = await Result.tryPromise({
    try: () => deps.store.delivery.commitReset(payload.continuationKey, resetId),
    catch: transient("agent.router.commit-reset"),
  });
  if (Result.isError(committed)) return committed;
  if (!committed.value) {
    return Result.err(
      new Transient({
        operation: "agent.router.commit-reset",
        detail: "reset cutover ownership was lost",
      }),
    );
  }
  if (!runtime.isStopped()) await kick(deps, payload.continuationKey);
  return Result.ok(undefined);
}

/** Claim a Discord interaction before forwarding its answer to prevent duplicate decisions. */
export async function answerHitl(
  deps: ConversationFlowDeps,
  { claim, payload }: ConversationAnswer,
): Promise<ConversationAnswerResult> {
  const claimed = await deps.store.hitl.claim(claim);
  if (claimed !== "acquired") return { status: claimed };
  const sent = await deps.eve.sendInteraction(payload);
  if (Result.isError(sent)) return { status: "failed", error: sent.error };
  const completed = await deps.store.hitl.accept(
    claim.dispatchId,
    claim.revision,
    claim.interactionId,
  );
  if (!completed) {
    deps.reporter.captureDefect(
      new InvariantViolated({
        invariant: "accepted interactions retain their claim",
        detail: "accepted HITL claim could not be completed",
      }),
      {
        op: "agent.hitl.complete",
        attributes: { dispatchId: claim.dispatchId, interactionId: claim.interactionId },
      },
    );
  }
  return { status: "accepted" };
}

interface ScheduleAdmission {
  readonly store: {
    readonly schedules: Pick<ConversationStore["schedules"], "claim" | "complete" | "release">;
  };
  readonly schedules: ConversationFlowDeps["schedules"];
  readonly reporter: Pick<ConversationFlowDeps["reporter"], "emit">;
}

/** Admit one scheduled occurrence. Retries can reuse the receipt after a lost acknowledgement. */
export async function admitScheduledFire(
  deps: ScheduleAdmission,
  payload: ScheduledFirePayload,
  submit: ConversationFlow["submit"],
): Promise<Result<void, KnownError>> {
  const claimToken = crypto.randomUUID();
  const receipts = deps.store.schedules;
  const claim = await Result.tryPromise({
    try: () => receipts.claim(payload, claimToken),
    catch: (cause) =>
      isPanic(cause) && InvariantViolated.is(cause.cause)
        ? cause.cause
        : transient("agent.schedule.claim")(cause),
  });
  if (Result.isError(claim)) return claim;
  if (claim.value === "accepted") return Result.ok(undefined);
  if (claim.value === "in-progress") {
    return Result.err(
      new Transient({
        operation: "agent.schedule.claim",
        detail: "scheduled occurrence is already being admitted",
      }),
    );
  }

  const admission = await Result.tryPromise({
    try: async () => {
      const admitted = await deps.schedules.admit(payload, submit);
      if (Result.isError(admitted)) return admitted;
      if (await receipts.complete(payload, claimToken)) return Result.ok(undefined);
      return Result.err(
        new Transient({
          operation: "agent.schedule.complete",
          detail: "scheduled occurrence admission receipt ownership was lost",
        }),
      );
    },
    catch: transient("agent.schedule.admit"),
  });
  const result = Result.flatten(admission);
  if (Result.isError(result)) {
    // Release only this attempt's lease. Cleanup must preserve the original failure.
    const released = await Result.tryPromise(() =>
      receipts.release(payload.occurrenceId, claimToken),
    );
    if (Result.isError(released)) {
      deps.reporter.emit({
        op: "agent.schedule.release",
        status: "error",
        errorTag: tagOf(released.error.cause),
        errorMessage: messageOf(released.error.cause),
        attributes: { occurrenceId: payload.occurrenceId },
      });
    }
  }
  return result;
}

/** Release the next request only once Discord shows the terminal outcome. */
export async function onParked(runtime: FlowRuntime, payload: ParkedPayload): Promise<void> {
  const { deps } = runtime;
  if (runtime.isStopped()) return;
  if ((await deps.store.renders.outcome(payload.dispatchId)) === undefined) {
    waitForPaint(runtime, payload);
    return;
  }
  if (runtime.isStopped()) return;

  const status = await deps.store.delivery.complete(payload);
  deps.reporter.emit({
    op: "agent.router.parked",
    status: "ok",
    attributes: {
      continuationKey: payload.continuationKey,
      messageId: payload.messageId,
      dispatchId: payload.dispatchId,
      sessionId: payload.sessionId,
      completion: status,
    },
  });
  if (status === "pending") waitForPaint(runtime, payload);
  if (status === "completed") await kick(deps, payload.continuationKey);
}

/** Ask the next sweep to render this dispatch before it retries queue completion. */
function waitForPaint(runtime: FlowRuntime, payload: ParkedPayload): void {
  runtime.pendingDispatches.add(payload.dispatchId);
  reportPendingRender(runtime.deps, payload);
}
