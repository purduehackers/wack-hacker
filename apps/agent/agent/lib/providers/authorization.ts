/** @fileoverview Rebuild each approval from its typed Eve call and the live Discord principal. */

import { Result } from "better-result";
import type { SessionInfo } from "eve/context";
import type { Interaction } from "eve/events";
import type { ApprovalResponseContext } from "eve/tools/approval";
import { z, json as jsonType } from "zod";

import {
  adminAllowed,
  discordAuth,
  discordRead,
  recheckCapability,
  sessionCapability,
} from "../../../lib/access.ts";
import { actionStore, type ActionRequest } from "../../../lib/actions.ts";
import { request, mayDecide } from "../../../lib/approvals.ts";
import { actionRisk, approvalNote, decide } from "../../../lib/policy.ts";
import { subject, type Subject } from "../../../lib/wire.ts";
import type { PendingProposal } from "../interaction-policy.ts";
import { operations, configured, permission, type OperationInfo } from "./catalog.ts";
import { discordOperations, mediaTools } from "./discord.ts";
import { redactProviderSecrets } from "./lib/policy/provider-redaction.ts";
import { blast, remote } from "./policy.ts";
import { cloudAction } from "./scope.ts";

/** Redis and session history cannot establish fresh administrator access. */
export async function operatorDecision(
  op: OperationInfo,
  scope: Subject,
  actor: string,
  read = discordRead,
  payload?: unknown,
) {
  const { resource, effect } = operationFacts(op, payload);
  const capability =
    effect === "read" && permission(op) === "organization.write"
      ? "organization.read"
      : permission(op);
  if (
    !configured(op) ||
    !(await recheckCapability(discordAuth({ ...scope, owner: actor }), capability, read))
  )
    return "deny";
  const member = scope.organizer ? "organizer" : "member";
  const decision = decide(member, resource, effect);
  if (decision !== "deny" || !(await adminAllowed(actor, read))) return decision;
  return decide("admin", resource, effect);
}

/** Check the actor again at reservation and at dispatch, using the original arguments. */
export async function operatorAllowed(...args: Parameters<typeof operatorDecision>) {
  return (await operatorDecision(...args)) !== "deny";
}

type Coordinates = Pick<
  ActionRequest,
  "sessionId" | "turnId" | "callId" | "interactionId" | "expiresAt"
>;
/** Describe actual provider behavior, including side effects inside generic calls. */
export function operationFacts(op: OperationInfo, input: unknown) {
  const { access } = op.spec;
  const resource =
    access.resource ?? (permission(op).startsWith("organization.") ? "team" : "public");
  const call = op.key === "cloudflare__execute" ? cloudAction(input) : undefined;
  if (call?.method === "GET") return { resource, effect: "read" } as const;
  const dns = op.key === "vercel__remove_record" || call?.path.split("/")[3] === "dns_records";
  const effect = dns ? "dns" : blast(op, input) ? "blast" : access.risk;
  return { resource, effect } as const;
}

/** Use a provider-qualified name and validated JSON in the fingerprint. */
export function operationRequest(
  op: OperationInfo,
  scope: Subject,
  input: z.JSONType,
  ids: Coordinates,
): ActionRequest {
  const { effect } = operationFacts(op, input);
  return {
    ...ids,
    principalId: scope.owner,
    provider: "integration",
    tool: "integrations",
    destination: scope.parent,
    revision: 1,
    risk: actionRisk(effect === "read" ? "write" : effect),
    args: { operation: op.key, input },
  };
}

/** A lost button acknowledgement must recover the same proposal without executing the tool again. */
export async function providerProposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
): Promise<PendingProposal | "unavailable" | "closed"> {
  const call = entry.call;
  if (!call) return "closed";
  const attachment = call.name.startsWith("discord_") && mediaTools.has(call.name.slice(8));
  const op = attachment
    ? (await discordOperations()).get(call.name)
    : (operations.get(call.name) ?? remote.get(call.name));
  if (!op) return attachment ? "unavailable" : "closed";
  const { resource, effect } = operationFacts(op, call.input);
  if (effect === "read") return "closed";
  const parsed = op.spec.input.safeParse(call.input);
  if (!parsed.success) return "closed";
  const store = actionStore();
  if (!store) return "unavailable";
  const json = jsonType().safeParse(parsed.data);
  if (!json.success) return "closed";
  const input = operationRequest(op, scope, json.data, {
    sessionId,
    turnId: entry.turnId,
    callId: call.callId,
    interactionId: entry.interactionId,
    expiresAt,
  });
  const text =
    approvalNote(resource, effect) +
    (effect === "blast" ? "This can email event subscribers.\n" : "") +
    op.domain +
    " / " +
    op.name +
    "\n" +
    JSON.stringify(redactProviderSecrets(parsed.data, op.name), undefined, 2);
  if (text.length > 5000) return "closed";
  const check = (actor: string) => operatorAllowed(op, scope, actor, undefined, json.data);
  const record = await store.propose(input, check);
  if (Result.isError(record))
    return record.error.reason === "unavailable" ? "unavailable" : "closed";
  if (request.safeParse(input).data?.fingerprint !== record.value.fingerprint) return "closed";
  return { record: record.value, check, input, text };
}

/** Reconstruct the requester from the signed Discord session for every call. */
export function requester(session: SessionInfo, op: OperationInfo) {
  const auth = session.auth.current;
  return subject.safeParse(
    auth &&
      !session.parent &&
      !session.schedule &&
      sessionCapability(session.auth, permission(op)) && {
        source: session.turn.metadata?.source,
        owner: auth.principalId,
        parent: auth.attributes.channelId,
        thread: auth.attributes.threadId,
        organizer: auth.attributes.organizer === "true",
      },
  ).data;
}

/** Both native and local tools must match the actor and exact interaction shown by Discord. */
export async function approved({ session, request: call, response }: ApprovalResponseContext) {
  const actor = response.principal;
  const ids = { sessionId: session.id, turnId: session.turn.id, callId: call.callId };
  const store = actionStore();
  if (!store) return Result.err(rejected);
  const found = await store.read(ids);
  if (Result.isError(found)) return Result.err(rejected);
  const record = found.value;
  if (
    record.provider !== "integration" ||
    record.interactionId !== call.interactionId ||
    record.principalId !== call.principal?.principalId ||
    actor.authenticator !== "discord" ||
    actor.principalType !== "user" ||
    actor.attributes.approvalInteraction !== call.interactionId ||
    actor.attributes.approvalAction !== record.id ||
    actor.principalId !== record.approverId ||
    !mayDecide(record, actor.principalId) ||
    record.status !== (response.decision === "approve" ? "authorized" : "denied")
  )
    return Result.err(rejected);
  return Result.ok({
    store,
    ids: { ...ids, interactionId: call.interactionId, expiresAt: record.expiresAt },
  });
}
export const rejected = {
  status: "rejected",
  reason: "Use the current Discord approval.",
} as const;
