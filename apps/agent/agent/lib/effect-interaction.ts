/** @fileoverview The gateway performs Discord writes. Eve reads only a matching terminal receipt. */

import { Result } from "better-result";
import type { SessionInfo, SessionAuthContext } from "eve/context";
import type { Interaction } from "eve/events";

import {
  adminAllowed,
  discordAuth,
  recheckCapability,
  sessionCapability,
} from "../../lib/access.ts";
import { actionStore, type ActionRecord } from "../../lib/actions.ts";
import { request } from "../../lib/approvals.ts";
import {
  effect,
  effectPrompt,
  effectRequest,
  permittedEffect,
  type Effect,
  type EffectResult,
} from "../../lib/effects.ts";
import { subject, type Subject } from "../../lib/wire.ts";
import { canResume, type PendingProposal } from "./interaction-policy.ts";

/** The immutable initiating identity and the current speaker must authorize this tool. */
export function effectScope(session: SessionInfo) {
  const auth = session.auth.current;
  const eligible =
    auth &&
    !session.parent &&
    !session.schedule &&
    sessionCapability(session.auth, "organization.write");
  return subject.safeParse(
    eligible && {
      source: session.turn.metadata?.source,
      owner: auth.principalId,
      parent: auth.attributes.channelId,
      thread: auth.attributes.threadId,
      organizer: auth.attributes.organizer === "true",
    },
  ).data;
}

/** Validate membership, grant policy and audience for the requester and any second approver. */
export function effectCheck(scope: Subject, value: Effect) {
  return async (actor: string) =>
    (!("roleId" in value) || (await adminAllowed(actor))) &&
    permittedEffect(scope, value, actor) &&
    recheckCapability(discordAuth({ ...scope, owner: actor }), "organization.write");
}

type Proposal = PendingProposal & { payload: Effect };

/** Recreate the same approval from the original tool call even after a lost button response. */
export async function effectProposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
): Promise<Proposal | "closed" | "unavailable"> {
  const store = actionStore();
  const payload = effect.safeParse(entry.call?.input).data;
  if (!scope.organizer || entry.call?.name !== "organizer_action" || !payload) return "closed";
  if (!store) return "unavailable";
  const input = effectRequest(scope, payload, {
    sessionId,
    turnId: entry.turnId,
    callId: entry.call.callId,
    interactionId: entry.interactionId,
    expiresAt,
  });
  const check = effectCheck(scope, payload);
  const previous = await store.read(input);
  if (Result.isError(previous) && previous.error.reason !== "missing") return "unavailable";
  const record =
    Result.isOk(previous) && !["pending", "authorized"].includes(previous.value.status)
      ? previous
      : await store.propose(input, check);
  if (Result.isError(record))
    return record.error.reason === "unavailable" ? "unavailable" : "closed";
  if (request.safeParse(input).data?.fingerprint !== record.value.fingerprint) return "closed";
  return { record: record.value, input, check, text: effectPrompt(scope.parent, payload), payload };
}

/** An authenticated button cannot resume another turn or carry authority into the next model call. */
export async function effectDecision(
  call: { sessionId: string; turnId: string; callId: string; interactionId: string },
  principal: SessionAuthContext | null,
  actor: SessionAuthContext,
  decision: "approve" | "deny",
  proposed: unknown,
) {
  const store = actionStore();
  const payload = effect.safeParse(proposed).data;
  if (
    !store ||
    !payload ||
    !principal ||
    actor.authenticator !== "discord" ||
    actor.principalType !== "user" ||
    actor.attributes.approvalInteraction !== call.interactionId ||
    principal.authenticator !== "discord" ||
    principal.principalType !== "user" ||
    actor.attributes.channelId !== principal.attributes.channelId ||
    actor.attributes.threadId !== principal.attributes.threadId ||
    actor.attributes.organizer !== "true" ||
    principal.attributes.organizer !== "true"
  )
    return false;
  const result = await store.read(call);
  if (Result.isError(result)) return false;
  const record = result.value;
  return (
    record.tool === "organizer_action" &&
    record.provider === "discord" &&
    record.interactionId === call.interactionId &&
    record.principalId === principal.principalId &&
    record.approverId === actor.principalId &&
    record.destination === principal.attributes.channelId &&
    (record.status === "denied") === (decision === "deny") &&
    canResume(record) &&
    request.safeParse({ ...record, args: payload }).data?.fingerprint === record.fingerprint
  );
}

function receipt(record: ActionRecord): EffectResult {
  if (record.status === "confirmed" && record.providerReceipt)
    return { status: "confirmed", providerReceipt: record.providerReceipt };
  if (record.status === "failed") return { status: "failed" };
  return { status: "unknown" };
}

/** A successful return from session.respond alone never provides evidence of a Discord write. */
export async function effectReceipt(
  session: SessionInfo,
  callId: string,
  input: Effect,
  signal: AbortSignal,
): Promise<EffectResult> {
  const scope = effectScope(session);
  const store = actionStore();
  const unknown = { status: "unknown" } as const;
  if (!scope || !store || signal.aborted || !(await effectCheck(scope, input)(scope.owner)))
    return unknown;
  const result = await store.read({ sessionId: session.id, turnId: session.turn.id, callId });
  if (Result.isError(result) || signal.aborted || !canResume(result.value)) return unknown;
  const bound = request.safeParse(effectRequest(scope, input, result.value)).data;
  if (bound?.fingerprint !== result.value.fingerprint) return unknown;
  return receipt(result.value);
}
