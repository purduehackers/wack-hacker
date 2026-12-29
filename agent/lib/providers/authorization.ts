/** @fileoverview Rebuild each approval from its typed Eve call and the live Discord principal. */
import { Result } from "better-result";
import type { Interaction } from "eve/events";
import { z, json as jsonType } from "zod";

import { discordAuth, discordRead, guildId, recheckCapability } from "../../../shared/access.ts";
import { DISCORD_IDS } from "../../../shared/core/discord/constants.ts";
import type { Subject } from "../../../shared/wire.ts";
import { actionStore, type ActionRequest } from "../actions.ts";
import { request } from "../approvals.ts";
import type { PendingProposal } from "../interaction-policy.ts";
import { operations, configured, permission, type Operation } from "./catalog.ts";
import { discordOperations, discordPolicy } from "./discord.ts";
import { redactProviderSecrets } from "./lib/policy/provider-redaction.ts";

const roles = z.object({ user: z.object({ id: z.string() }), roles: z.array(z.string()) });
/** Redis and session history cannot establish fresh administrator access. */
export async function operatorAllowed(
  op: Operation,
  scope: Subject,
  actor: string,
  read = discordRead,
) {
  if (
    !configured(op) ||
    !(await recheckCapability(discordAuth({ ...scope, owner: actor }), permission(op), read))
  )
    return false;
  if (op.spec.access.minRole !== "admin") return true;
  const membership = roles.safeParse(await read("/guilds/" + guildId + "/members/" + actor)).data;
  return membership?.user.id === actor && membership.roles.includes(DISCORD_IDS.roles.ADMIN);
}

type Coordinates = Pick<
  ActionRequest,
  "sessionId" | "turnId" | "callId" | "interactionId" | "expiresAt"
>;
/** Use a provider-qualified name and validated JSON in the fingerprint. */
export function operationRequest(
  op: Operation,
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
    risk: op.spec.access.confirm === "second-party" ? "high-impact" : "write",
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
  if (!call || !scope.organizer) return "closed";
  const remote = discordPolicy.has(call.name);
  const op = remote ? (await discordOperations()).get(call.name) : operations.get(call.name);
  if (!op) return remote ? "unavailable" : "closed";
  if (permission(op) !== "organization.write") return "closed";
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
    op.domain +
    " / " +
    op.name +
    "\n" +
    JSON.stringify(redactProviderSecrets(parsed.data, op.name), undefined, 2);
  if (text.length > 5000) return "closed";
  const check = (actor: string) => operatorAllowed(op, scope, actor);
  const record = await store.propose(input, check);
  if (Result.isError(record))
    return record.error.reason === "unavailable" ? "unavailable" : "closed";
  if (request.safeParse(input).data?.fingerprint !== record.value.fingerprint) return "closed";
  return { record: record.value, check, input, text };
}
