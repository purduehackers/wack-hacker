/** @fileoverview Bridge one bound Eve approval at a time to the authenticated gateway. */

import { recheckMember, type DiscordReader } from "@wack/discord/members.ts";
import { Result } from "better-result";
import {
  activeTurn,
  foldEvents,
  openInteractions,
  position,
  type Interaction,
  type ReceivedEvent,
  type SessionView,
  type TurnObservation,
} from "eve/events";
import type { Session } from "eve/sessions";
import { z } from "zod";

import { discordAuth } from "../../lib/access.ts";
import {
  actionStore,
  actionId,
  staleDiscordClaimMs,
  type ActionRecord,
} from "../../lib/actions.ts";
import { mayDecide, type Recheck } from "../../lib/approvals.ts";
import type { Effect } from "../../lib/effects.ts";
import { reviewer } from "../../lib/policy.ts";
import type { Approval, Decision, Stop, Subject } from "../../lib/wire.ts";
import { effectProposal } from "./effect-interaction.ts";
import {
  canResumeWithAccess,
  type PendingProposal,
  type StoredReview,
} from "./interaction-policy.ts";
import { memoryProposal, decideMemory } from "./memory-interaction.ts";
import { providerProposal } from "./providers/authorization.ts";
import { operations, permission } from "./providers/catalog.ts";
import { mediaTools } from "./providers/discord.ts";
import { remote } from "./providers/policy.ts";
import { reminderProposal } from "./reminder-interaction.ts";
const closed = "closed";
const unavailable = "unavailable";
type ReviewSession = Pick<Session, "id" | "respond" | "stream" | "cancel">;

function reviewCall(view: SessionView, turn: string) {
  return openInteractions(view).find(
    (item) =>
      item.turnId === turn &&
      item.request.kind === "approval" &&
      !!item.call &&
      (["review_memory", "organizer_action", "reminder"].includes(item.call.name) ||
        operations.has(item.call.name) ||
        remote.has(item.call.name) ||
        (item.call.name.startsWith("discord_") && mediaTools.has(item.call.name.slice(8)))),
  );
}

/** Only the committed interaction's timestamp determines its lifetime, even after a restart. */
export function interactionExpiry(events: readonly ReceivedEvent[], id: string) {
  const opened = events.find(
    (line) =>
      line.type === "interaction.opened" &&
      z.object({ interactionId: z.string() }).safeParse(line.data).data?.interactionId === id,
  );
  return (Date.parse(opened?.meta.at ?? "") || 0) + 10 * 60_000;
}

type Proposal = PendingProposal & {
  ref?: Parameters<typeof decideMemory>[3];
  payload?: Effect;
};

async function proposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
  decision?: Decision["decision"],
): Promise<Proposal | StoredReview | "closed" | "unavailable"> {
  switch (entry.call?.name) {
    case "review_memory":
      return memoryProposal(scope, entry, sessionId, expiresAt);
    case "organizer_action":
      return effectProposal(scope, entry, sessionId, expiresAt);
    case "reminder":
      return reminderProposal(scope, entry, sessionId, expiresAt);
    default:
      return providerProposal(scope, entry, sessionId, expiresAt, decision);
  }
}

/** The actual reviewer is the responder. The original requester's session and tool scope stay fixed. */
async function settle(
  session: ReviewSession,
  scope: Subject,
  record: ActionRecord,
  check: Recheck,
) {
  if (
    !record.approverId ||
    record.principalId !== scope.owner ||
    !(await canResumeWithAccess(record, check))
  )
    return false;
  const auth = discordAuth({ ...scope, owner: record.approverId });
  const { interactionId } = record;
  const optionId = record.status === "denied" ? "deny" : "approve";
  await session.respond([{ interactionId, optionId }], {
    idempotencyKey: "review:" + record.id,
    auth: {
      ...auth,
      attributes: {
        ...auth.attributes,
        approvalInteraction: interactionId,
        approvalAction: record.id,
      },
    },
  });
  return true;
}

/** Another request can settle this card during the evidence check. */
async function closeIfOpen(session: ReviewSession, view: SessionView, waiting: Interaction) {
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
  if (pending && interactionExpiry(events, pending.interactionId) <= Date.now())
    await closeIfOpen(session, view, pending);
}

/** The replacement writer reconstructs the immutable payload to look for provider evidence. */
function pendingCard({
  record,
  payload,
  text,
  input,
}: Proposal): Approval | "unavailable" | "closed" {
  const { status, expiresAt, id } = record;
  const local = operations.get(
    z.object({ operation: z.string() }).safeParse(input.args).data?.operation ?? "",
  );
  const capability =
    local && permission(local) === "public.create"
      ? ("public.create" as const)
      : ("organization.write" as const);
  const now = Date.now();
  if (
    status === "executing" &&
    (!payload || now - record.updatedAt < staleDiscordClaimMs || expiresAt <= now)
  )
    return unavailable;
  const deliver = status === "authorized" || status === "executing";
  if (status !== "pending" && !(deliver && payload)) return closed;
  return {
    id,
    text,
    expiresAt,
    review: reviewer(record.risk),
    ...(record.provider !== "memory" && { capability }),
    ...(deliver && { dispatch: payload }),
  };
}

/** Recover an approved call from Eve. The fresh Discord writer alone may claim and execute it. */
export async function pendingApproval(
  session: ReviewSession,
  view: SessionView,
  scope: Subject,
  events: readonly ReceivedEvent[],
): Promise<Approval | "closed" | "unavailable"> {
  const task = activeTurn(view);
  if (!task || task.metadata?.source !== scope.source) return closed;
  const waiting = reviewCall(view, task.turnId);
  if (!waiting) return closed;
  const result = await proposal(
    scope,
    waiting,
    session.id,
    interactionExpiry(events, waiting.interactionId),
  );
  if (result === unavailable) return unavailable;
  if (result !== closed) {
    const card = "input" in result ? pendingCard(result) : closed;
    if (card !== closed) return card;
    if (await settle(session, scope, result.record, result.check)) return closed;
  }
  await closeIfOpen(session, view, waiting);
  return closed;
}

/** An approval requires the current payload. A cancellation can use the original card. */
export async function respond(session: ReviewSession, view: SessionView, op: Decision) {
  const rejected = Response.json({ kind: "rejected" });
  const task = activeTurn(view);
  const waiting = reviewCall(view, op.turn);
  const store = actionStore();
  if (
    !store ||
    task?.turnId !== op.turn ||
    task.metadata?.source !== op.source ||
    !waiting?.call ||
    op.id !== actionId({ sessionId: session.id, turnId: task.turnId, callId: waiting.call.callId })
  )
    return rejected;
  const bound = await store.read(op.id);
  if (
    Result.isError(bound) ||
    bound.value.status !== "pending" ||
    bound.value.interactionId !== waiting.interactionId ||
    !mayDecide(bound.value, op.actor)
  )
    return rejected;
  const result = await proposal(op, waiting, session.id, bound.value.expiresAt, op.decision);
  if (
    result === closed ||
    result === unavailable ||
    result.record.status !== "pending" ||
    (!("input" in result) && op.decision !== "deny")
  )
    return rejected;
  const saved = !("input" in result)
    ? await store.decline(result.record, op.actor, result.check)
    : result.ref
      ? await decideMemory(store, op, result.input, result.ref)
      : await store.decide(result.input, op.actor, op.decision === "approve", result.check);
  if (Result.isError(saved) || saved.value.approverId !== op.actor) return rejected;
  if (
    !(saved.value.provider === "discord" && saved.value.status === "authorized") &&
    !(await settle(session, op, saved.value, result.check))
  )
    return rejected;
  return Response.json({ kind: "pending", session: session.id, turn: op.turn });
}

/** Cancellation invalidates unfinished decisions. In-flight writes retain their receipts. */
export async function cancelApprovals(sessionId: string, turnId: string) {
  await actionStore()?.invalidateTurn(sessionId, turnId);
}

/** A stop keeps the requester's session. Only a current organizer can intervene in another person's thread task. */
export async function requestStop(
  session: Pick<Session, "id" | "cancel">,
  task: Pick<TurnObservation, "turnId" | "status" | "metadata"> | undefined,
  op: Stop,
  read?: DiscordReader,
) {
  if (
    session.id !== op.session ||
    task?.turnId !== op.turn ||
    task.status !== "running" ||
    task.metadata?.source !== op.source
  )
    return "rejected";
  const { actor, parent, thread } = op;
  if (
    actor &&
    actor !== op.owner &&
    (parent === thread ||
      !(await recheckMember(
        { owner: actor, parent, thread, organizer: false, review: true },
        read,
      )))
  )
    return "rejected";
  const delivery = await session.cancel({ turnId: op.turn });
  if (delivery.sessionId !== op.session) return "rejected";
  await cancelApprovals(session.id, op.turn);
  return "cancellation-requested";
}
