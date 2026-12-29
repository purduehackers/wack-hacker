/**
 * @fileoverview Render each dispatch under a Redis lease and record the revision Discord received.
 */

import { LeaseDuration } from "@repo/shared/conversations";
import { InvariantViolated, messageOf, tagOf, Transient, UpstreamError } from "@repo/shared/errors";
import type { KnownError } from "@repo/shared/errors";
import type { ParkedPayload } from "@repo/shared/wire";
import { Result } from "better-result";

import { renderHitl } from "../../agent/hitl/components.ts";
import { readTaskControl } from "../../agent/render/control-state.ts";
import { createRenderer, toRendererProjection } from "../../agent/render/renderer.ts";
import {
  needsWorkCard,
  publicFooter,
  renderWorkCard,
  workCardTitle,
} from "../../agent/render/work-card.ts";
import { continueTrace, traceOperation } from "../../framework/observability.ts";
import { stopFollowing, subagentProgress } from "./subagent-follower.ts";
import type { ConversationFlowDeps, RenderWork } from "./types.ts";

function emit(
  deps: ConversationFlowDeps,
  dispatchId: string,
  operation: string,
  error: unknown,
  status: "error" | "defect",
): void {
  deps.reporter.emit({
    op: operation,
    status,
    errorTag: tagOf(error),
    errorMessage: messageOf(error),
    attributes: { dispatchId },
  });
}

/** Report a failed render for the recovery sweep to retry. */
export function reportFailure(
  deps: ConversationFlowDeps,
  dispatchId: string,
  operation: string,
  error: unknown,
): void {
  emit(deps, dispatchId, operation, error, "error");
}

/**
 * Retrying cannot repair a corrupt intent, target or projection.
 */
async function discardDefect(
  deps: ConversationFlowDeps,
  dispatchId: string,
  claimToken: string,
  operation: string,
  error: KnownError,
): Promise<Result<never, KnownError>> {
  deps.reporter.captureDefect(error, { op: operation, attributes: { dispatchId } });
  emit(deps, dispatchId, operation, error, "defect");
  await deps.store.render.discard(dispatchId, claimToken);
  return Result.err(error);
}

async function loadWork(
  deps: ConversationFlowDeps,
  dispatchId: string,
  claimToken: string,
): Promise<Result<RenderWork | undefined, KnownError>> {
  const desired = await deps.store.renders.intent(dispatchId);
  if (Result.isError(desired)) {
    return discardDefect(deps, dispatchId, claimToken, "agent.render.decode-intent", desired.error);
  }
  if (desired.value === undefined) {
    await deps.store.render.discard(dispatchId, claimToken);
    return Result.ok(undefined);
  }

  const targetResult = await deps.store.renders.target(dispatchId);
  if (Result.isError(targetResult)) {
    return discardDefect(
      deps,
      dispatchId,
      claimToken,
      "agent.render.decode-target",
      targetResult.error,
    );
  }
  const target = targetResult.value;
  if (target === undefined) {
    return discardDefect(
      deps,
      dispatchId,
      claimToken,
      "agent.render.target",
      new InvariantViolated({
        invariant: "every render intent has an immutable bot target",
        detail: "missing render target",
      }),
    );
  }

  const intent = desired.value;
  if (
    target.dispatchId !== intent.dispatchId ||
    target.continuationKey !== intent.continuationKey ||
    target.messageId !== intent.messageId
  ) {
    return discardDefect(
      deps,
      dispatchId,
      claimToken,
      "agent.render.target-mismatch",
      new InvariantViolated({
        invariant: "each intent belongs to its bot target",
        detail: "dispatch, continuation or message ID differs",
      }),
    );
  }

  const loaded = await deps.store.renders.projection(dispatchId, target.anchorMessageId);
  if (Result.isError(loaded)) {
    return discardDefect(
      deps,
      dispatchId,
      claimToken,
      "agent.render.decode-projection",
      loaded.error,
    );
  }
  return Result.ok({
    intent,
    target,
    projection: toRendererProjection(loaded.value),
    appliedRevision: loaded.value.appliedRevision,
  });
}

async function indexTurn(
  deps: ConversationFlowDeps,
  dispatchId: string,
  work: RenderWork,
): Promise<boolean> {
  const ids = [
    work.projection.anchorMessageId,
    ...work.projection.overflow.map((item) => item.messageId),
  ];
  for (const id of ids) {
    if (id === undefined) continue;
    const indexed = await deps.turnMessages.record(id, {
      sessionId: work.intent.sessionId,
      eveTurnId: work.intent.eveTurnId,
      requesterUserId: work.target.requesterUserId,
    });
    if (Result.isError(indexed)) {
      reportFailure(deps, dispatchId, "agent.render.index", indexed.error);
      return false;
    }
  }
  return true;
}

/** An unavailable cancellation route must not block the normal answer. */
async function canStop(deps: ConversationFlowDeps, work: RenderWork) {
  const supported = await Result.tryPromise(() => deps.eve.supportsCancel(work.intent));
  if (Result.isError(supported)) {
    reportFailure(
      deps,
      work.intent.dispatchId,
      "agent.work-card.cancel-capability",
      supported.error.cause,
    );
  }
  return supported.unwrapOr(false);
}

/** Keep one request title across subsequent edits and process restarts. */
async function prepareReply(deps: ConversationFlowDeps, work: RenderWork, progress?: string) {
  const { intent, target, projection } = work;
  const saved = await readTaskControl(deps.store.cancellations, deps.reporter, intent.dispatchId);
  const control =
    saved?.sessionId === intent.sessionId && saved.eveTurnId === intent.eveTurnId
      ? saved
      : undefined;
  if (
    !projection.workCard &&
    !needsWorkCard(intent, progress) &&
    !control?.request &&
    !control?.outcome
  )
    return {
      text: intent.text || (intent.phase === "streaming" ? "Working…" : ""),
      footer: publicFooter(intent.footer),
    };
  if (!projection.workCard) {
    const delivery = await deps.store.deliveries.read(target.continuationKey);
    const source =
      delivery?.dispatchId === intent.dispatchId && delivery.messageId === intent.messageId
        ? delivery.deliveryRaw
        : undefined;
    projection.workCard = { title: workCardTitle(source) };
  }
  const canCancel =
    intent.phase === "streaming" &&
    control !== undefined &&
    !control.request &&
    !control.outcome &&
    (await canStop(deps, work));
  const card = renderWorkCard({
    intent,
    target,
    title: projection.workCard.title,
    progress,
    control,
    canCancel,
  });
  return { text: card.text, card };
}

async function reserveWrite(
  deps: ConversationFlowDeps,
  dispatchId: string,
  claimToken: string,
  messageId?: string,
): Promise<boolean> {
  // A successful Redis reply can spend an entire lease waiting for this worker to resume.
  const deadline = performance.now() + LeaseDuration.Paint;
  const wallDeadline = Date.now() + LeaseDuration.Paint;
  const renewed = await deps.store.render.renew(dispatchId, claimToken, messageId);
  return renewed && performance.now() < deadline && Date.now() < wallDeadline;
}

async function paint(
  deps: ConversationFlowDeps,
  dispatchId: string,
  claimToken: string,
  work: RenderWork,
): Promise<boolean> {
  // Hide progress on terminal frames.
  const progress = work.intent.phase === "streaming" ? subagentProgress(dispatchId) : undefined;
  // A delegated turn can change its narration without publishing another revision.
  const current = work.appliedRevision >= work.intent.revision;
  const narrated = (progress ?? "") === (work.projection.subagentActivity ?? "");
  if (deps.store.render.needsRepaint(claimToken)) {
    // Keep every message ID. A stale edit can invalidate previously saved hashes.
    delete work.projection.anchorContentHash;
    delete work.projection.hitlContentHash;
    delete work.projection.artifactMessageId;
    delete work.projection.embedMessageId;
    for (const entry of work.projection.overflow) delete entry.contentHash;
  } else if (current && narrated) return true;

  const renderer = createRenderer(
    {
      rest: deps.rest,
      latestClaim: () => deps.store.hitl.latest(dispatchId),
      seal: deps.store.render.needsSeal(claimToken),
      loadArtifact: (artifact) =>
        deps.eve.fetchArtifact(artifact, dispatchId, work.target.continuationKey),
      channelId: work.target.channelId,
      sourceMessageId: work.target.messageId,
      replyToMessageId: work.target.replyToMessageId,
      checkpoint: (state) =>
        deps.store.render.checkpoint(dispatchId, claimToken, state, work.appliedRevision),
      verifyLease: (messageId) => reserveWrite(deps, dispatchId, claimToken, messageId),
    },
    work.projection,
  );
  const hitl = work.intent.phase === "streaming" ? renderHitl(work.intent) : undefined;
  const painted = await renderer.write({
    ...(await prepareReply(deps, work, progress)),
    artifacts: work.intent.artifacts,
    embeds: work.intent.embeds,
    activity: "",
    notice: hitl?.notice,
    components: hitl?.components,
    mentionUserIds: hitl?.mentionUserIds,
    hitlKey: hitl?.key,
    subagentActivity: progress,
    terminal: work.intent.phase !== "streaming",
  });
  if (work.intent.phase !== "streaming") stopFollowing(dispatchId);

  if (Result.isError(painted)) {
    reportFailure(deps, dispatchId, "agent.render.paint", painted.error);
    if (
      painted.error instanceof UpstreamError &&
      painted.error.status >= 400 &&
      painted.error.status < 500 &&
      (painted.error.status !== 404 || deps.store.render.needsSeal(claimToken))
    ) {
      await deps.store.render.discard(dispatchId, claimToken);
    }
    return false;
  }
  return work.intent.phase === "streaming" || indexTurn(deps, dispatchId, work);
}

/** Apply the latest intent and let the worker know if a newer revision arrived. */
export async function applyLatest(
  deps: ConversationFlowDeps,
  dispatchId: string,
): Promise<"done" | "newer"> {
  const claimToken = await deps.store.render.claim(dispatchId);
  if (claimToken === undefined) return "done";

  const startedAt = Date.now();
  let releaseClaim = true;
  try {
    const loaded = await loadWork(deps, dispatchId, claimToken);
    if (Result.isError(loaded) || loaded.value === undefined) return "done";
    const work = loaded.value;
    const result = await continueTrace(work.intent.traceparent, () =>
      traceOperation(
        "agent.render.apply",
        async () => {
          if (!(await paint(deps, dispatchId, claimToken, work))) return "done";

          const completion = await deps.store.render.complete({
            dispatchId,
            claimToken,
            projection: work.projection,
            appliedRevision: Math.max(work.appliedRevision, work.intent.revision),
            terminal: work.intent.phase !== "streaming",
          });
          releaseClaim = false;
          if (completion === "lost") {
            reportFailure(
              deps,
              dispatchId,
              "agent.render.complete",
              new Transient({
                operation: "complete Discord render",
                detail: "render lease was lost",
              }),
            );
            return "done";
          }
          deps.reporter.emit({
            op: "agent.render.apply",
            status: "ok",
            durationMs: Date.now() - startedAt,
            attributes: {
              dispatchId,
              phase: work.intent.phase,
              revision: work.intent.revision,
              completion,
            },
          });
          return completion === "newer" ? "newer" : "done";
        },
        { "agent.dispatch.id": dispatchId, "agent.render.phase": work.intent.phase },
      ),
    );
    return result;
  } finally {
    if (releaseClaim) {
      const released = await Result.tryPromise(() =>
        deps.store.render.release(dispatchId, claimToken),
      );
      if (Result.isError(released)) {
        reportFailure(deps, dispatchId, "agent.render.release", released.error.cause);
      }
    }
  }
}

/** Record why the parked delivery must wait before advancing the queue. */
export function reportPendingRender(deps: ConversationFlowDeps, payload: ParkedPayload): void {
  deps.reporter.emit({
    op: "agent.router.parked",
    status: "error",
    errorTag: "Transient",
    errorMessage: "terminal Discord render is still pending",
    attributes: {
      continuationKey: payload.continuationKey,
      dispatchId: payload.dispatchId,
    },
  });
}
