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
import { decide } from "../../../lib/policy.ts";
import { subject, type Subject } from "../../../lib/wire.ts";
import type { PendingProposal } from "../interaction-policy.ts";
import { operations, configured, permission, type OperationInfo } from "./catalog.ts";
import { discordOperations, mediaTools } from "./discord.ts";
import { redactProviderSecrets } from "./lib/policy/provider-redaction.ts";
import { blast, remote } from "./policy.ts";
import { cloudAction } from "./scope.ts";

/** Redis and session history cannot establish fresh administrator access. */
export async function operatorAllowed(
  op: OperationInfo,
  scope: Subject,
  actor: string,
  read = discordRead,
  payload?: unknown,
) {
  if (
    !configured(op) ||
    !(await recheckCapability(discordAuth({ ...scope, owner: actor }), permission(op), read))
  )
    return false;
  const admin = op.spec.access.minRole === "admin" || dnsChange(op, payload);
  if (admin && !(await adminAllowed(actor, read))) return false;
  const resource = admin ? "admin" : permission(op).startsWith("organization.") ? "team" : "public";
  return decide(admin ? "admin" : scope.organizer ? "organizer" : "member", resource) !== "deny";
}

type Coordinates = Pick<
  ActionRequest,
  "sessionId" | "turnId" | "callId" | "interactionId" | "expiresAt"
>;
function dnsChange(op: OperationInfo, input: unknown) {
  if (op.key !== "cloudflare__execute") return false;
  const call = cloudAction(input);
  return !!call && call.method !== "GET" && call.path.split("/")[3] === "dns_records";
}

/** The validated payload determines whether this change needs a second person. */
function operationRisk(op: OperationInfo, input: z.JSONType) {
  const dns = dnsChange(op, input);
  const admin = op.spec.access.minRole === "admin" || dns;
  const second =
    !dns &&
    (blast(op, input) ||
      op.spec.access.risk === "destructive" ||
      op.spec.access.confirm === "second-party");
  const decision = decide(
    admin ? "admin" : "organizer",
    admin ? "admin" : "team",
    second ? (admin ? "ask_second_admin" : "ask_second_organizer") : "ask_requester",
  );
  return decision === "ask_requester" ? "write" : "high-impact";
}

/** Use a provider-qualified name and validated JSON in the fingerprint. */
export function operationRequest(
  op: OperationInfo,
  scope: Subject,
  input: z.JSONType,
  ids: Coordinates,
): ActionRequest {
  return {
    ...ids,
    principalId: scope.owner,
    provider: "integration",
    tool: "integrations",
    destination: scope.parent,
    revision: 1,
    risk: operationRisk(op, input),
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
  if (op.spec.access.risk === "read" || (!scope.organizer && permission(op) !== "public.create"))
    return "closed";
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
    (blast(op, json.data)
      ? "This can email event subscribers. A second organizer must approve.\n"
      : "") +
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
        staff: auth.attributes.staff === "true",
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
