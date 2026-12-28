/** @fileoverview Keep the request's Discord destination and recheck the responder's current roles. */

import { UserRole } from "@repo/shared/discord";
import { type Forbidden, Unauthenticated } from "@repo/shared/errors";
import { Result } from "better-result";
import type { SessionContext } from "eve/context";
import type { ToolContext } from "eve/tools";
import type { ApprovalConfiguration } from "eve/tools/approval";
import { z } from "zod";

import { authorizeApproval } from "../policy/approval.ts";
import { decideCapability } from "../policy/engine.ts";
import { requirePrincipal } from "../policy/principal.ts";
import {
  CapabilityKind,
  Confirmation,
  RiskLevel,
  type AuthAttribute,
  type CapabilityDescriptor,
} from "../policy/types.ts";
import { discordSnowflake } from "../schema.ts";
import type { ScheduleOwner } from "./store.ts";

type ScheduleMutationName = "schedule_task" | "cancel_task";
const memberRolesSchema = z.array(discordSnowflake).max(64);

function discordId(value: AuthAttribute | undefined): string | undefined {
  return discordSnowflake.safeParse(value).data;
}

function memberRoles(value: AuthAttribute | undefined): Result<string[], Unauthenticated> {
  const roles = memberRolesSchema.safeParse(value);
  return roles.success
    ? Result.ok(roles.data)
    : Result.err(
        new Unauthenticated({ reason: "scheduled tasks require current Discord role identifiers" }),
      );
}

function mutationCapability(name: ScheduleMutationName): CapabilityDescriptor {
  return {
    kind: CapabilityKind.Tool,
    name,
    minRole: UserRole.Organizer,
    risk: RiskLevel.Write,
    confirmation: Confirmation.Self,
  };
}

/** Only the current Discord user can list or manage their scheduled tasks. */
export function requireScheduleOwner(ctx: SessionContext): Result<ScheduleOwner, Unauthenticated> {
  const auth = ctx.session.auth.current;
  if (
    auth?.authenticator !== "discord" ||
    auth.principalType !== "user" ||
    !discordSnowflake.safeParse(auth.principalId).success
  ) {
    return Result.err(new Unauthenticated({ reason: "scheduled tasks require a Discord user" }));
  }

  const attributes = auth.attributes;
  const channelId =
    discordId(attributes["renderChannelId"]) ??
    discordId(attributes["threadId"]) ??
    discordId(attributes["channelId"]);
  if (channelId === undefined) {
    return Result.err(
      new Unauthenticated({ reason: "scheduled tasks require a Discord channel destination" }),
    );
  }

  return memberRoles(attributes.memberRoles).map((roles) => ({
    ownerId: auth.principalId,
    channelId,
    memberRoles: roles,
  }));
}

/** Eve preserves the original requester in session auth. Only the responder carries fresh roles. */
export async function requireScheduleMutationOwner(
  ctx: ToolContext,
  name: ScheduleMutationName,
): Promise<Result<ScheduleOwner, Unauthenticated | Forbidden>> {
  const owner = requireScheduleOwner(ctx);
  if (Result.isError(owner)) return owner;
  const responder = ctx.approval?.responder;
  if (responder === undefined) {
    return Result.err(
      new Unauthenticated({ reason: "schedule changes require user confirmation" }),
    );
  }
  const authorized = await authorizeApproval({
    capability: mutationCapability(name),
    domain: "schedule",
    sessionId: ctx.session.id,
    callId: ctx.callId,
    toolName: ctx.toolName,
    requester: ctx.session.auth.current,
    responder,
  });
  if (Result.isError(authorized)) return authorized;
  return memberRoles(responder.attributes.memberRoles).map((roles) => ({
    ...owner.value,
    memberRoles: roles,
  }));
}

/** Only the requesting organizer can approve or deny a scheduled change. */
export function scheduleMutationApproval(name: ScheduleMutationName): ApprovalConfiguration {
  const capability = mutationCapability(name);
  return {
    request(ctx) {
      const owner = requireScheduleOwner(ctx);
      if (Result.isError(owner)) return { type: "denied", reason: owner.error.message };
      const principal = requirePrincipal(ctx.session.auth.current);
      if (Result.isError(principal)) return { type: "denied", reason: principal.error.message };
      const decision = decideCapability(principal.value, capability);
      if (Result.isError(decision)) return { type: "denied", reason: decision.error.message };
      if (
        ctx.toolName !== name ||
        !decision.value.execute ||
        decision.value.approve !== Confirmation.Self
      ) {
        return { type: "denied", reason: "Policy denied this schedule change." };
      }
      return "user-approval";
    },
    async response(ctx) {
      const authorized = await authorizeApproval({
        capability,
        domain: "schedule",
        sessionId: ctx.session.id,
        callId: ctx.request.callId,
        toolName: ctx.request.toolName,
        requester: ctx.request.principal,
        responder: ctx.response.principal,
      });
      return Result.isError(authorized)
        ? { status: "rejected", reason: authorized.error.message }
        : { status: "allowed" };
    },
  };
}
