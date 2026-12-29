/** @fileoverview Rebuild a memory review against fresh evidence before every decision. */
import { Result } from "better-result";
import type { SessionInfo } from "eve/context";
import type { Interaction } from "eve/events";
import { z } from "zod";

import {
  discordAuth,
  discordRead,
  recheckCapability,
  sessionCapability,
} from "../../shared/access.ts";
import type { MemoryHit } from "../../shared/memory.ts";
import { publicProjectReview } from "../../shared/policy.ts";
import { type Decision, subject, type Subject } from "../../shared/wire.ts";
import {
  ActionFailure,
  actionId,
  actionStore,
  ActionStore,
  type ActionRequest,
} from "./actions.ts";
import { request as fingerprint } from "./approvals.ts";
import {
  boundChange,
  confirmedChange,
  mutation,
  prompt,
  reviewTarget,
  type Mutation,
} from "./memory/changes.ts";
import { restSourceCheck } from "./memory/discord.ts";
import { review } from "./memory/store.ts";

const closed = "closed";
const unavailable = "unavailable";

/** Review grants expire with access to the specific channel and the organizer role. */
export function memoryCheck(scope: Subject) {
  return async (actor: string) =>
    process.env.WACK_MEMORY_REVIEW === "1" &&
    actor === scope.owner &&
    recheckCapability(discordAuth(scope), "memory.review");
}

function request(
  scope: Subject,
  hit: MemoryHit,
  ids: Pick<ActionRequest, "sessionId" | "turnId" | "interactionId" | "callId" | "expiresAt">,
  decision: Mutation["decision"],
): ActionRequest {
  return {
    sessionId: ids.sessionId,
    turnId: ids.turnId,
    callId: ids.callId,
    interactionId: ids.interactionId,
    expiresAt: ids.expiresAt,
    principalId: scope.owner,
    destination: scope.thread,
    provider: "memory",
    tool: "review_memory",
    risk: "write",
    revision: hit.revision,
    args: boundChange(hit, decision),
  };
}

/** Reconstruct the payload from Eve and the current record on every projection or click. */
export async function memoryProposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
) {
  const store = actionStore();
  const ref = mutation.safeParse(entry.call?.input).data;
  if (
    !store ||
    !ref ||
    entry.call?.name !== "review_memory" ||
    (!scope.organizer && !publicProjectReview(scope.parent)) ||
    process.env.WACK_MEMORY_REVIEW !== "1"
  )
    return closed;
  const ids = {
    sessionId,
    turnId: entry.turnId,
    callId: entry.call.callId,
    interactionId: entry.interactionId,
    expiresAt,
  };
  const existing = await store.read(ids);
  if (Result.isError(existing) && existing.error.reason !== "missing") return unavailable;
  // A committed rejection removed the text. Recovery can only replay the original denial.
  if (
    Result.isOk(existing) &&
    existing.value.status === "denied" &&
    existing.value.interactionId === entry.interactionId &&
    existing.value.principalId === scope.owner &&
    existing.value.approverId === scope.owner &&
    existing.value.destination === scope.thread &&
    existing.value.tool === "review_memory"
  )
    return { declined: existing.value };
  let deferred = false;
  const check = restSourceCheck(scope, (path) =>
    discordRead(path, () => {
      deferred = true;
    }),
  );
  const hit = await reviewTarget(scope, ref, check);
  if (Result.isError(hit)) {
    if (deferred) return unavailable;
    await store.invalidate(actionId(ids));
    return closed;
  }
  const input = request(scope, hit.value, ids, ref.decision);
  const record =
    Result.isOk(existing) && existing.value.expiresAt > Date.now()
      ? existing
      : await store.propose(input, memoryCheck(scope));
  if (Result.isError(record)) return record.error.reason === "unavailable" ? unavailable : closed;
  if (fingerprint.safeParse(input).data?.fingerprint !== record.value.fingerprint) {
    await store.invalidate(record.value.id);
    return closed;
  }
  return {
    input,
    record: record.value,
    text: prompt(hit.value, ref.decision),
    ref,
    check: memoryCheck(scope),
  };
}

/** Eve skips denied tools. Commit the rejection and the bound button decision in one transaction. */
export async function decideMemory(
  store: ActionStore,
  op: Decision,
  input: ActionRequest,
  ref: Mutation,
) {
  const allowed = memoryCheck(op);
  if (op.actor !== op.owner)
    return Result.err(
      new ActionFailure({ reason: "forbidden", message: "Only the review requester may respond" }),
    );
  if (op.decision === "approve") return store.decide(input, op.actor, true, allowed);
  // Denial of a change preserves the current verified or disputed record.
  if (ref.decision) return store.decide(input, op.actor, false, allowed);
  if (!(await allowed(op.actor))) return store.invalidate(op.id);
  const rejected = await review(op, ref, "reject", undefined, {
    id: op.id,
    async reserve(tx) {
      const result = await new ActionStore(tx).decide(
        input,
        op.actor,
        false,
        async (actor) => actor === op.actor,
      );
      return (
        Result.isOk(result) &&
        result.value.status === "denied" &&
        result.value.approverId === op.actor
      );
    },
  });
  return rejected
    ? store.read(op.id)
    : Result.err(new ActionFailure({ reason: "unavailable", message: "Rejection unavailable" }));
}

/** Public project sessions can request a role check without inheriting the organizer identity. */
export function reviewSession(auth: SessionInfo["auth"]) {
  const current = auth.current;
  return (
    sessionCapability(auth, "memory.review") ||
    (current?.attributes.organizer === "false" &&
      publicProjectReview(z.string().safeParse(current.attributes.channelId).data ?? "") &&
      sessionCapability(auth, "memory.propose"))
  );
}

/** Eve retains the requesting principal during execution. A click cannot change the tool scope. */
export function reviewer(session: SessionInfo) {
  const auth = session.auth.current;
  const allowed =
    auth &&
    !session.parent &&
    !session.schedule &&
    process.env.WACK_MEMORY_REVIEW === "1" &&
    reviewSession(session.auth);
  return subject.safeParse(
    allowed && {
      source: session.turn.metadata?.source,
      owner: auth.principalId,
      parent: auth.attributes.channelId,
      thread: auth.attributes.threadId,
      organizer: auth.attributes.organizer === "true",
    },
  ).data;
}

/** Only a verified memory receipt can confirm the effect. A timeout leaves it unknown. */
export async function verifyMemory(
  session: SessionInfo,
  callId: string,
  ref: Mutation,
  signal: AbortSignal,
) {
  const scope = reviewer(session);
  const store = actionStore();
  const failed = { status: "failed" } as const;
  const uncertain = { status: "unknown" } as const;
  if (!scope || !store || signal.aborted) return failed;
  const read = await store.read({ sessionId: session.id, turnId: session.turn.id, callId });
  if (Result.isError(read)) return uncertain;
  const record = read.value;
  if (record.status === "confirmed" && record.providerReceipt)
    return (await confirmedChange(scope, ref, record)) && (await memoryCheck(scope)(scope.owner))
      ? ({ status: "confirmed", providerReceipt: record.providerReceipt } as const)
      : failed;
  if (record.status === "executing" || record.status === "unknown") return uncertain;
  if (record.status !== "authorized") return failed;
  const hit = await reviewTarget(scope, ref, restSourceCheck(scope));
  if (Result.isError(hit)) {
    await store.invalidate(record.id);
    return failed;
  }
  const result = await store.dispatch(
    request(scope, hit.value, record, ref.decision),
    memoryCheck(scope),
    async (id) => {
      if (signal.aborted) return failed;
      return (await review(scope, ref, ref.decision ?? "approve", undefined, id))
        ? { status: "confirmed", providerReceipt: id }
        : uncertain;
    },
  );
  if (
    Result.isError(result) ||
    result.value.status === "unknown" ||
    result.value.status === "executing"
  )
    return uncertain;
  return result.value.status === "confirmed" && result.value.providerReceipt
    ? ({ status: "confirmed", providerReceipt: result.value.providerReceipt } as const)
    : failed;
}
