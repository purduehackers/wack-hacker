/** @fileoverview Bridge one bound Eve approval at a time to the authenticated gateway. */
import { Result } from "better-result";
import type { SessionInfo } from "eve/context";
import {
  activeTurn,
  foldEvents,
  openInteractions,
  position,
  type Interaction,
  type ReceivedEvent,
  type SessionView,
} from "eve/events";
import type { Session } from "eve/sessions";
import { z } from "zod";

import { discordAuth, recheckCapability, sessionCapability } from "../../shared/access.ts";
import { memoryRef, type MemoryHit, type MemoryRef } from "../../shared/memory.ts";
import { publicProjectReview } from "../../shared/policy.ts";
import { type Approval, type Decision, subject, type Subject } from "../../shared/wire.ts";
import {
  ActionFailure,
  actionId,
  actionStore,
  ActionStore,
  type ActionRecord,
  type ActionRequest,
} from "./actions.ts";
import { request as fingerprint } from "./approvals.ts";
import { restSourceCheck } from "./memory/discord.ts";
import { validProposalSources } from "./memory/recall.ts";
import { review, reviewProposal } from "./memory/store.ts";

const closed = "closed";
const unavailable = "unavailable";

function check(scope: Subject) {
  return async (actor: string) =>
    process.env.WACK_MEMORY_REVIEW === "1" &&
    actor === scope.owner &&
    recheckCapability(discordAuth(scope), "memory.review");
}

function prompt(hit: MemoryHit) {
  const prior = hit.replaces
    ? "\nReplaces " + hit.replaces.id + " revision " + hit.replaces.revision + "."
    : "";
  return "Verify this " + hit.kind + " for this thread?" + prior + "\n\n" + hit.content;
}

function request(
  scope: Subject,
  hit: MemoryHit,
  ids: Pick<ActionRequest, "sessionId" | "turnId" | "interactionId" | "callId" | "expiresAt">,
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
    args: { id: hit.id, revision: hit.revision, text: prompt(hit) },
  };
}

function reviewCall(view: SessionView, turn: string) {
  return openInteractions(view).find(
    (item) =>
      item.turnId === turn &&
      item.request.kind === "approval" &&
      item.call?.name === "review_memory",
  );
}

/** Only the committed interaction's timestamp determines its lifetime, even after a restart. */
function expires(events: readonly ReceivedEvent[], id: string) {
  const opened = events.find(
    (line) =>
      line.type === "interaction.opened" &&
      z.object({ interactionId: z.string() }).safeParse(line.data).data?.interactionId === id,
  );
  return (Date.parse(opened?.meta.at ?? "") || 0) + 10 * 60_000;
}

async function proposal(scope: Subject, entry: Interaction, sessionId: string, expiresAt: number) {
  const store = actionStore();
  const ref = memoryRef.safeParse(entry.call?.input).data;
  if (
    !store ||
    !ref ||
    !entry.call ||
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
  const hit = await reviewProposal(scope, ref);
  if (!hit || !(await validProposalSources(scope, ref, restSourceCheck(scope)))) {
    await store.invalidate(actionId(ids));
    return closed;
  }
  const input = request(scope, hit, ids);
  const record =
    Result.isOk(existing) && existing.value.expiresAt > Date.now()
      ? existing
      : await store.propose(input, check(scope));
  if (Result.isError(record)) return record.error.reason === "unavailable" ? unavailable : closed;
  if (fingerprint.safeParse(input).data?.fingerprint !== record.value.fingerprint) {
    await store.invalidate(record.value.id);
    return closed;
  }
  return { input, record: record.value, text: prompt(hit), ref };
}

/** Resend a recorded decision after a crash using the same Eve idempotency key. */
async function settle(session: Session, scope: Subject, record: ActionRecord) {
  if (
    !record.approverId ||
    record.approverId !== scope.owner ||
    (record.status !== "authorized" && record.status !== "denied")
  )
    return false;
  const auth = discordAuth(scope);
  const { interactionId } = record;
  const optionId = record.status === "authorized" ? "approve" : "deny";
  await session.respond([{ interactionId, optionId }], {
    idempotencyKey: "review:" + record.id,
    auth: { ...auth, attributes: { ...auth.attributes, approvalInteraction: interactionId } },
  });
  return true;
}

/** Another request can settle this card during the evidence check. */
async function closeIfOpen(session: Session, view: SessionView, waiting: Interaction) {
  const tail = await Array.fromAsync(session.stream({ follow: false, startIndex: position(view) }));
  const current = reviewCall(foldEvents(view, tail), waiting.turnId);
  if (current?.interactionId === waiting.interactionId) {
    await session.cancel({ turnId: waiting.turnId });
    await cancelApprovals(session.id, waiting.turnId);
  }
}

/** Recover if the gateway retires a job before it cancels the Eve interaction. */
export async function expireReview(
  session: Session,
  view: SessionView,
  events: readonly ReceivedEvent[],
) {
  const turn = activeTurn(view);
  const pending = turn && reviewCall(view, turn.turnId);
  if (pending && expires(events, pending.interactionId) <= Date.now())
    await closeIfOpen(session, view, pending);
}

/** An approval is a waiting state of the original turn, never a new message. */
export async function pendingApproval(
  session: Session,
  view: SessionView,
  scope: Subject,
  events: readonly ReceivedEvent[],
): Promise<Approval | "closed" | "unavailable"> {
  const task = activeTurn(view);
  if (!task || task.metadata?.source !== scope.source) return closed;
  const waiting = reviewCall(view, task.turnId);
  if (!waiting) return closed;
  const result = await proposal(scope, waiting, session.id, expires(events, waiting.interactionId));
  if (result === unavailable) return unavailable;
  if (result !== closed) {
    const record = result.declined ?? result.record;
    if (record.status === "pending" && result.text)
      return { id: record.id, review: "requester", text: result.text, expiresAt: record.expiresAt };
    if (
      record.approverId &&
      (await check(scope)(record.approverId)) &&
      (await settle(session, scope, record))
    )
      return closed;
  }
  await closeIfOpen(session, view, waiting);
  return closed;
}

/** Eve skips denied tools. Commit the rejection and the bound button decision in one transaction. */
async function decide(store: ActionStore, op: Decision, input: ActionRequest, ref: MemoryRef) {
  const allowed = check(op);
  if (op.decision === "approve") return store.decide(input, op.actor, true, allowed);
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

/** Rebuild every field from the live Eve call and database before recording a click. */
export async function respond(session: Session, view: SessionView, op: Decision) {
  const rejected = Response.json({ kind: "rejected" });
  const task = activeTurn(view);
  const waiting = reviewCall(view, op.turn);
  const store = actionStore();
  if (
    !store ||
    op.actor !== op.owner ||
    task?.turnId !== op.turn ||
    task.metadata?.source !== op.source ||
    !waiting?.call ||
    op.id !== actionId({ sessionId: session.id, turnId: task.turnId, callId: waiting.call.callId })
  )
    return rejected;
  const bound = await store.read(op.id);
  if (Result.isError(bound) || bound.value.interactionId !== waiting.interactionId) return rejected;
  const result = await proposal(op, waiting, session.id, bound.value.expiresAt);
  if (
    result === closed ||
    result === unavailable ||
    result.declined ||
    result.record.status !== "pending"
  )
    return rejected;
  const saved = await decide(store, op, result.input, result.ref);
  if (Result.isError(saved) || !(await settle(session, op, saved.value))) return rejected;
  return Response.json({ kind: "pending", session: session.id, turn: op.turn });
}

/** Cancellation invalidates unfinished decisions. In-flight writes retain their receipts. */
export async function cancelApprovals(sessionId: string, turnId: string) {
  await actionStore()?.invalidateTurn(sessionId, turnId);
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
  ref: MemoryRef,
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
    return { status: "confirmed", providerReceipt: record.providerReceipt } as const;
  if (record.status === "executing" || record.status === "unknown") return uncertain;
  if (record.status !== "authorized") return failed;
  const hit = await reviewProposal(scope, ref);
  if (!hit || !(await validProposalSources(scope, ref, restSourceCheck(scope)))) {
    await store.invalidate(record.id);
    return failed;
  }
  const result = await store.dispatch(request(scope, hit, record), check(scope), async (id) => {
    if (signal.aborted) return failed;
    return (await review(scope, ref, "approve", undefined, id))
      ? { status: "confirmed", providerReceipt: id }
      : uncertain;
  });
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
