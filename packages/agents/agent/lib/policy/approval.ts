/** @fileoverview Eve keeps the requester on the turn. Only the response carries fresh Discord roles. */
import { roleAtLeast, roleFromMemberRoles, UserRole } from "@repo/shared/discord";
import { Forbidden } from "@repo/shared/errors";
import { Result } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import type { ApprovalPolicyStore } from "./approval-record.ts";
import { decideCapability } from "./engine.ts";
import { requirePrincipal } from "./principal.ts";
import {
  Confirmation,
  PolicySource,
  type CapabilityDescriptor,
  type PolicyPrincipal,
} from "./types.ts";

export interface ExecutionAuthority {
  readonly principal: PolicyPrincipal;
  readonly decidedBy?: string;
}

interface ApprovalCall {
  readonly capability: CapabilityDescriptor;
  readonly domain: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly requester: SessionAuthContext | null;
  readonly responder: SessionAuthContext;
}

const memberRoles = z.array(z.string());

/** Only organizers or admins can confirm another member's request. */
export function expectedApproverRole(minimum: UserRole): Exclude<UserRole, "public"> {
  return minimum === UserRole.Public ? UserRole.Organizer : minimum;
}

function discordUser(auth: SessionAuthContext | null): auth is SessionAuthContext {
  return (
    auth?.authenticator === "discord" &&
    auth.principalType === "user" &&
    auth.principalId !== "" &&
    auth.attributes.source !== PolicySource.Scheduled &&
    memberRoles.safeParse(auth.attributes.memberRoles).success
  );
}

/**
 * Check the responder before Eve accepts a response and again before execution.
 * Only self-approval works without a policy store.
 */
export async function authorizeApproval(
  call: ApprovalCall,
  readPolicy?: ApprovalPolicyStore["read"],
): Promise<Result<ExecutionAuthority, Forbidden>> {
  const { capability, requester, responder } = call;
  const denied = () =>
    Result.err(
      new Forbidden({
        required: "a valid confirmation",
        actual: "unauthorized",
        subject: capability.name,
      }),
    );
  if (call.toolName !== capability.name || !discordUser(requester) || !discordUser(responder)) {
    return denied();
  }

  const original = requirePrincipal(requester);
  const current = requirePrincipal(responder);
  if (Result.isError(original) || Result.isError(current)) return denied();
  const decision = decideCapability(original.value, capability);
  if (Result.isError(decision) || !decision.value.execute) return denied();
  const sameUser = original.value.userId === current.value.userId;
  const decidedBy = current.value.userId;
  if (decision.value.approve === Confirmation.Self) {
    if (!sameUser || !roleAtLeast(current.value.role, capability.minRole)) return denied();
    return Result.ok({ principal: current.value, decidedBy });
  }

  const minimum = expectedApproverRole(capability.minRole);
  if (
    decision.value.approve !== Confirmation.SecondParty ||
    readPolicy === undefined ||
    sameUser ||
    !roleAtLeast(current.value.role, minimum) ||
    responder.attributes.approvalRequesterId !== requester.principalId
  )
    return denied();

  const refreshed = memberRoles.safeParse(responder.attributes.approvalRequesterMemberRoles);
  if (!refreshed.success) return denied();
  const role = roleFromMemberRoles(refreshed.data);
  if (!roleAtLeast(role, capability.minRole)) return denied();

  const policy = await readPolicy(call.sessionId, call.callId);
  if (
    Result.isError(policy) ||
    policy.value === undefined ||
    policy.value.requesterUserId !== requester.principalId ||
    policy.value.domain !== call.domain ||
    policy.value.tool !== capability.name ||
    policy.value.risk !== capability.risk ||
    policy.value.minApproverRole !== minimum
  )
    return denied();

  return Result.ok({ principal: { ...original.value, role }, decidedBy });
}
