/**
 * @fileoverview Recover pending renders and deliveries from their durable indexes.
 */

import { RecoveryRequired } from "@repo/shared/errors";
import type { KnownError } from "@repo/shared/errors";
import type { DeliveryPayload } from "@repo/shared/wire";
import { Result } from "better-result";

import { kick, onParked } from "./queue.ts";
import { applyLatest, reportFailure } from "./render.ts";
import { followSubagent, stopFollowing } from "./subagent-follower.ts";
import type { ConversationFlowDeps, FlowRuntime } from "./types.ts";

const MAX_CONCURRENT_RENDERS = 4;
const SWEEP_DRAIN_TIMEOUT_MS = 15_000;

/** The two ways a delivery ends badly, as the thread and the operator see them. */
const EXPIRED = {
  op: "agent.router.expire-admission",
  operation: "agent delivery",
  detail: "the turn ran past the hard cap without finishing",
  remediation: "send the message again to retry",
} as const;

const UNACKNOWLEDGED = {
  op: "agent.router.recover-admission",
  operation: "agent delivery admission",
  detail: "the admission lease expired before Eve acknowledgement was durable",
  remediation: "reset the conversation before retrying",
} as const;

type BadEnding = typeof EXPIRED | typeof UNACKNOWLEDGED;

/**
 * Report a failed delivery. Return false when the recovery operation itself failed.
 */
function announce(
  deps: ConversationFlowDeps,
  continuationKey: string,
  outcome: Result<DeliveryPayload | undefined, KnownError>,
  ending: BadEnding,
): boolean {
  if (Result.isError(outcome)) {
    deps.reporter.captureDefect(outcome.error, {
      op: ending.op,
      attributes: { continuationKey },
    });
    return false;
  }
  if (outcome.value === undefined) return true;
  const error = new RecoveryRequired(ending);
  deps.reporter.emit({
    op: ending.op,
    status: "error",
    errorTag: error._tag,
    errorMessage: error.message,
    attributes: {
      continuationKey,
      messageId: outcome.value.messageId,
      dispatchId: outcome.value.dispatchId,
    },
  });
  return true;
}

/**
 * Delegated turns publish no renders. Start their follower from the sweep and
 * reuse that stream across subsequent sweeps.
 */
async function watchDelegation(deps: ConversationFlowDeps, continuationKey: string): Promise<void> {
  const holder = await deps.store.deliveries.holder(continuationKey);
  if (holder === undefined) return;
  const { dispatchId } = holder;
  const delegation = await deps.store.delegations.current(dispatchId);
  if (Result.isError(delegation)) {
    // Without the follower this turn cannot renew its lease.
    deps.reporter.captureDefect(delegation.error, {
      op: "agent.router.decode-delegation",
      attributes: { continuationKey, dispatchId },
    });
    return;
  }
  if (delegation.value === undefined) {
    stopFollowing(dispatchId);
    return;
  }
  followSubagent(deps, dispatchId, continuationKey, delegation.value, async () => {
    await applyLatest(deps, dispatchId);
  });
}

async function recoverQueue(runtime: FlowRuntime, continuationKey: string): Promise<void> {
  const { deps } = runtime;
  // Expire abandoned turns first so they cannot block later messages.
  announce(deps, continuationKey, await deps.store.delivery.expire(continuationKey), EXPIRED);
  const held = await deps.store.deliveries.read(continuationKey);
  if (held !== undefined) {
    const recovery = await deps.store.delivery.recover(continuationKey, held.dispatchId);
    if (!announce(deps, continuationKey, recovery, UNACKNOWLEDGED)) return;
    if (runtime.isStopped()) return;
    await watchDelegation(deps, continuationKey);
  }
  await kick(deps, continuationKey);
}

async function recoverActiveQueues(runtime: FlowRuntime): Promise<void> {
  const { deps } = runtime;
  if (runtime.isStopped()) return;
  for (const continuationKey of await deps.store.deliveries.conversations()) {
    if (runtime.isStopped()) break;
    const recovered = await Result.tryPromise(() => recoverQueue(runtime, continuationKey));
    if (Result.isError(recovered)) {
      deps.reporter.captureDefect(recovered.error.cause, {
        op: "agent.router.recover-queue",
        attributes: { continuationKey },
      });
    }
  }
}

async function reconcileParked(runtime: FlowRuntime): Promise<void> {
  const { deps } = runtime;
  const keys = new Set(await deps.store.deliveries.awaitingReconcile());
  for (const continuationKey of runtime.pendingContinuations) keys.add(continuationKey);
  runtime.pendingContinuations.clear();
  for (const continuationKey of keys) {
    // Unreadable markers count as absent so one bad marker cannot block the sweep.
    const parked = await deps.store.deliveries.parked(continuationKey);
    if (parked !== undefined) {
      await onParked(runtime, parked);
      continue;
    }
    // Drop orphaned entries here so later sweeps avoid repeating the lookup.
    await deps.store.delivery.unadvertise(continuationKey);
  }
}

async function renderDispatches(runtime: FlowRuntime): Promise<void> {
  const { deps } = runtime;
  await deps.store.render.migrateWatches();
  const ready = new Set(await deps.store.renders.pending());
  for (const dispatchId of runtime.pendingDispatches) ready.add(dispatchId);
  runtime.pendingDispatches.clear();
  const dispatches = [...ready];
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < dispatches.length && !runtime.isStopped()) {
      const dispatchId = dispatches[cursor++];
      if (dispatchId === undefined) return;
      const drained = await Result.tryPromise(async () => {
        let result = await applyLatest(deps, dispatchId);
        while (result === "newer" && !runtime.isStopped()) {
          // Drain revisions that arrive during a Discord write.
          result = await applyLatest(deps, dispatchId);
        }
      });
      if (Result.isError(drained)) {
        reportFailure(deps, dispatchId, "agent.render.worker", drained.error.cause);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT_RENDERS, dispatches.length) }, worker),
  );
}

/** Render first so parked deliveries have a terminal outcome before their queues advance. */
export async function sweepOnce(runtime: FlowRuntime): Promise<void> {
  await renderDispatches(runtime);
  await reconcileParked(runtime);
  await recoverActiveQueues(runtime);
}

/** Waits for an in-flight sweep, but never past the shutdown budget. */
export async function awaitSweepDrain(sweepRunning: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SWEEP_DRAIN_TIMEOUT_MS);
    timer.unref();
  });
  await Promise.race([sweepRunning, timeout]);
  if (timer) clearTimeout(timer);
}
