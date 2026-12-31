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
import {
  actionStore,
  ActionFailure,
  type ActionRequest,
  type ActionStore,
} from "../../../lib/actions.ts";
import {
  request,
  mayDecide,
  approvalLifetimeMs,
  actionId,
  type Call,
  type Recheck,
} from "../../../lib/approvals.ts";
import { actionRisk, approvalNote, decide } from "../../../lib/policy.ts";
import { approval, subject, type Decision, type Subject } from "../../../lib/wire.ts";
import type { PendingProposal, StoredReview } from "../interaction-policy.ts";
import { operations, configured, permission, type OperationInfo } from "./catalog.ts";
import { discordOperations, mediaTools } from "./discord.ts";
import { blast, remote } from "./policy.ts";
import { broadcastPreview, providerReview, reviewPayload } from "./review.ts";
import { cloudAction, sendsCloudMail } from "./scope.ts";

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
    op.domain === "hunter" && effect !== "read"
      ? "organization.write"
      : effect === "read" && permission(op) === "organization.write"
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
  if (
    op.domain === "hunter" &&
    z.object({ save_leads: z.literal(true) }).safeParse(input).success
  ) {
    const single =
      op.name === "Email-Finder" || z.object({ limit: z.literal(1) }).safeParse(input).success;
    return { resource, effect: single ? "edit" : "blast" } as const;
  }
  if (op.key === "github__label_write") {
    const method = z.object({ method: z.string() }).safeParse(input).data?.method;
    if (method === "delete") return { resource, effect: "destructive" } as const;
    if (method === "create" || method === "update") return { resource, effect: "edit" } as const;
  }
  if (
    op.domain === "notion" &&
    z
      .object({ archived: z.literal(true) })
      .or(z.object({ in_trash: z.literal(true) }))
      .safeParse(input).success
  )
    return { resource, effect: "destructive" } as const;
  const dns = op.key === "vercel__remove_record" || call?.path.split("/")[3] === "dns_records";
  if (blast(op, input) || sendsCloudMail(call))
    return { resource, effect: "communication" } as const;
  const effect = dns ? "dns" : access.risk;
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

/** Use a stable identity for a policy edit. A retry must reuse the original expiry and payload. */
export async function editRequest(
  store: ActionStore,
  op: OperationInfo,
  scope: Subject,
  input: z.JSONType,
  { call, check }: { call: Call; check: Recheck },
) {
  if (operationFacts(op, input).effect !== "edit")
    return Result.err(
      new ActionFailure({ reason: "forbidden", message: "This operation needs review." }),
    );
  const prior = await store.read(call);
  if (prior.isErr() && prior.error.reason !== "missing") return prior;
  const proposal = operationRequest(op, scope, input, {
    ...call,
    interactionId: "policy:" + actionId(call),
    expiresAt: prior.isOk() ? prior.value.expiresAt : Date.now() + approvalLifetimeMs,
  });
  return (await store.edit(proposal, check)).map(() => proposal);
}

/** Cancelling a saved broadcast only needs the original card. A retry can repeat the same denial. */
async function broadcastCancellation(
  store: ActionStore,
  scope: Subject,
  ids: Coordinates,
  cancel: boolean,
) {
  const saved = await store.read(ids);
  if (saved.isErr()) return saved.error.reason === "missing" ? "preview" : "unavailable";
  const prior = saved.value;
  if (!cancel && prior.status !== "denied") return "preview";
  if (
    prior.provider !== "integration" ||
    prior.principalId !== scope.owner ||
    prior.destination !== scope.parent ||
    prior.interactionId !== ids.interactionId
  )
    return "closed";
  return prior;
}

/** A lost button acknowledgement must recover the same proposal without executing the tool again. */
export async function providerProposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
  decision?: Decision["decision"],
): Promise<PendingProposal | StoredReview | "unavailable" | "closed"> {
  const call = entry.call;
  if (!call) return "closed";
  const attachment = call.name.startsWith("discord_") && mediaTools.has(call.name.slice(8));
  const op = attachment
    ? (await discordOperations()).get(call.name)
    : (operations.get(call.name) ?? remote.get(call.name));
  if (!op) return attachment ? "unavailable" : "closed";
  const { resource, effect } = operationFacts(op, call.input);
  if (effect === "read" || effect === "edit") return "closed";
  const json = jsonType().safeParse(op.spec.input.safeParse(call.input).data);
  if (!json.success) return "closed";
  const store = actionStore();
  if (!store) return "unavailable";
  const check = (actor: string) => operatorAllowed(op, scope, actor, undefined, json.data);
  const ids = {
    sessionId,
    turnId: entry.turnId,
    callId: call.callId,
    interactionId: entry.interactionId,
    expiresAt,
  };
  const broadcast = op.key === "resend__send-broadcast" && decision !== "approve";
  if (broadcast) {
    const prior = await broadcastCancellation(store, scope, ids, decision === "deny");
    if (prior === "closed" || prior === "unavailable") return prior;
    if (prior !== "preview") return { record: prior, check };
  }
  const draft = await reviewPayload(op, json.data);
  if (draft.isErr()) return "unavailable";
  const input = operationRequest(op, scope, draft.value, ids);
  const preview = broadcast ? await broadcastPreview(draft.value) : draft.value;
  const text = approvalNote(resource, effect) + providerReview(op, preview, blast(op, json.data));
  if (!approval.shape.text.safeParse(text).success) return "closed";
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
