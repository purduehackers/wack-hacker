/**
 * @fileoverview Manage the lifecycle of the bot's conversation reconciler.
 */

import type { MessagePayload } from "@repo/shared/wire";
import { Result } from "better-result";

import type { AgentError } from "../../agent/client.ts";
import { createCancellationQueue } from "./cancel.ts";
import { admitScheduledFire, answerHitl, resetAndKick, submitMessage } from "./queue.ts";
import { stopAllFollowers } from "./subagent-follower.ts";
import { awaitSweepDrain, sweepOnce } from "./sweep.ts";
import type { ConversationFlow, ConversationFlowDeps, FlowRuntime } from "./types.ts";

export type {
  ConversationAnswer,
  ConversationAnswerResult,
  ConversationFlow,
  ConversationFlowDeps,
  ConversationWake,
} from "./types.ts";

const RECOVERY_INTERVAL_MS = 15_000;

/** Combine incoming requests and periodic recovery into one sweep at a time. */
export function createConversationFlow(deps: ConversationFlowDeps): ConversationFlow {
  const pendingDispatches = new Set<string>();
  const pendingContinuations = new Set<string>();
  let stopped = false;
  let started = false;
  let sweepRequested = false;
  let sweepScheduled = false;
  let sweepRunning: Promise<void> | undefined;
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  const cancellations = createCancellationQueue(deps, () => stopped);
  const runtime: FlowRuntime = {
    deps,
    pendingDispatches,
    pendingContinuations,
    isStopped: () => stopped,
  };

  function submit(payload: MessagePayload): Promise<Result<void, AgentError>> {
    return submitMessage(runtime, payload);
  }

  async function drainSweeps(): Promise<void> {
    cancellations.wake();
    if (sweepRunning) return sweepRunning;
    sweepRunning = (async () => {
      do {
        sweepRequested = false;
        await sweepOnce(runtime);
      } while (sweepRequested && !stopped);
    })().finally(() => {
      sweepRunning = undefined;
      if (sweepRequested && !stopped) scheduleSweep();
    });
    return sweepRunning;
  }

  function scheduleSweep(): void {
    sweepRequested = true;
    if (!started || stopped || sweepScheduled) return;
    sweepScheduled = true;
    queueMicrotask(() => {
      sweepScheduled = false;
      void Result.tryPromise(drainSweeps).then((outcome) => {
        if (Result.isError(outcome)) {
          deps.reporter.captureDefect(outcome.error.cause, { op: "agent.router.recovery" });
        }
      });
    });
  }

  return {
    submit,
    reset: (payload) => resetAndKick(runtime, payload),
    answer: (answer) => answerHitl(deps, answer),
    supportsCancel: (target) => deps.eve.supportsCancel(target),
    cancel: (payload) =>
      cancellations.request(payload).finally(() => {
        pendingDispatches.add(payload.dispatchId);
        scheduleSweep();
      }),
    admitSchedule: (payload) => admitScheduledFire(deps, payload, submit),
    wake: (hint = {}) => {
      if (stopped) return;
      if (hint.dispatchId) pendingDispatches.add(hint.dispatchId);
      if (hint.continuationKey) pendingContinuations.add(hint.continuationKey);
      scheduleSweep();
    },
    sweep: async () => {
      if (stopped) return;
      sweepRequested = true;
      await drainSweeps();
    },
    start: async () => {
      if (started || stopped) return;
      started = true;
      sweepRequested = true;
      await drainSweeps();
      if (stopped) return;
      recoveryTimer = setInterval(scheduleSweep, RECOVERY_INTERVAL_MS);
      recoveryTimer.unref();
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      // Close child streams so a half-read stream cannot renew its lease during shutdown.
      stopAllFollowers();
      if (recoveryTimer) clearInterval(recoveryTimer);
      await awaitSweepDrain(
        Promise.all([sweepRunning, cancellations.drain()]).then(() => undefined),
      );
    },
  };
}
