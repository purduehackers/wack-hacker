/** @fileoverview Persist Stop before delivery and recover only the exact original command. */
import type { CancellationStatus, ConversationStore } from "@repo/shared/conversations";
import type { Reporter } from "@repo/shared/result/observe";
import type { CancelRequestPayload } from "@repo/shared/wire";
import { Result } from "better-result";

import type { ConversationAgentClient } from "../../agent/routed-client.ts";

interface CancellationDeps {
  readonly eve: Pick<ConversationAgentClient, "sendCancel" | "supportsCancel">;
  readonly store: {
    readonly cancellations: Pick<
      ConversationStore["cancellations"],
      "request" | "read" | "pending" | "acknowledge" | "forgetPending"
    >;
  };
  readonly reporter: Reporter;
}

async function deliverCancellation(
  deps: CancellationDeps,
  payload: CancelRequestPayload,
): Promise<CancellationStatus> {
  const result = await deps.eve.sendCancel(payload);
  if (Result.isError(result)) {
    deps.reporter.emit({
      op: "agent.cancel.delivery",
      status: "error",
      errorTag: result.error._tag,
      attributes: { dispatchId: payload.dispatchId },
    });
    // A lost acknowledgement leaves the original command pending for the next sweep.
    return "pending";
  }
  const { status } = result.value;
  // Ingress can win the race after local admission. Recovery still owns the request.
  if (status === "busy") return "pending";
  await deps.store.cancellations.acknowledge(payload, status);
  return status;
}

async function recoverCancellation(deps: CancellationDeps, dispatchId: string): Promise<void> {
  const outcome = await Result.tryPromise(async () => {
    const control = await deps.store.cancellations.read(dispatchId);
    if (control?.request?.status !== "pending") {
      await deps.store.cancellations.forgetPending(dispatchId);
      return;
    }
    await deliverCancellation(deps, control.request.payload);
  });
  if (Result.isError(outcome))
    deps.reporter.captureDefect(outcome.error.cause, {
      op: "agent.cancel.recover",
      attributes: { dispatchId },
    });
}

const MAX_CONCURRENT_CANCELLATIONS = 2;

/**
 * Let the render sweep continue while Stop waits on HTTP. Rotate through pending
 * requests so a stalled deployment cannot starve the whole queue.
 */
export function createCancellationQueue(deps: CancellationDeps, isStopped: () => boolean) {
  const active = new Map<string, Promise<void | CancellationStatus>>();
  let scanning: Promise<void> | undefined;
  let cursor = 0;

  /** Keep the first click and its original roles. Share its delivery slot with recovery. */
  async function request(payload: CancelRequestPayload): Promise<CancellationStatus> {
    if (isStopped() || !(await deps.eve.supportsCancel(payload))) return "unsupported";
    const status = await deps.store.cancellations.request(payload);
    if (status !== "pending") return status;
    const { dispatchId } = payload;
    const saved = await deps.store.cancellations.read(dispatchId);
    if (!saved?.request) return "stale";
    if (saved.request.status !== "pending") return saved.request.status;
    if (
      isStopped() ||
      active.size >= MAX_CONCURRENT_CANCELLATIONS ||
      active.has(dispatchId) ||
      saved.request.payload.interactionId !== payload.interactionId
    )
      return "pending";

    const delivery = deliverCancellation(deps, saved.request.payload).finally(() => {
      active.delete(dispatchId);
    });
    active.set(dispatchId, delivery);
    return delivery;
  }

  async function scan(): Promise<void> {
    const dispatches = (await deps.store.cancellations.pending()).sort();
    const start = cursor;
    for (let checked = 0; checked < dispatches.length; checked += 1) {
      if (isStopped() || active.size >= MAX_CONCURRENT_CANCELLATIONS) break;
      const index = (start + checked) % dispatches.length;
      cursor = (index + 1) % dispatches.length;
      const dispatchId = dispatches[index];
      if (dispatchId === undefined || active.has(dispatchId)) continue;
      const delivery = recoverCancellation(deps, dispatchId).finally(() => {
        active.delete(dispatchId);
      });
      active.set(dispatchId, delivery);
    }
  }

  return {
    request,
    wake: (): void => {
      if (isStopped() || scanning !== undefined) return;
      scanning = Result.tryPromise(scan)
        .then((result) => {
          if (Result.isError(result))
            deps.reporter.captureDefect(result.error.cause, { op: "agent.cancel.scan" });
        })
        .finally(() => {
          scanning = undefined;
        });
    },
    /** Stop scheduling new jobs before waiting within the shared shutdown budget. */
    drain: async (): Promise<void> => {
      await scanning;
      await Promise.allSettled(active.values());
    },
  };
}
