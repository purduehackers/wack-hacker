/** @fileoverview A tool can choose the payload. The approved destination is bound to the receipt. */

import { z } from "zod";

import { adminAllowed, discordAuth, recheckCapability } from "./access.ts";
import type { ActionRecord, ActionRequest, settlement } from "./approvals.ts";
import { approvalNote, actionRisk, allowedRole, decide, discordId } from "./policy.ts";
import type { Subject } from "./wire.ts";

const text = z
  .string()
  .refine(
    (value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value.replaceAll("\n", "").replaceAll("\t", "")),
  );
export const effect = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("announce"),
    channelId: discordId.exactOptional(),
    content: text.trim().min(1).max(1800),
  }),
  z.strictObject({
    kind: z.literal("topic"),
    channelId: discordId.exactOptional(),
    previous: text.max(1024),
    topic: text.trim().min(1).max(1024),
  }),
  z.strictObject({ kind: z.literal("revoke"), memberId: discordId, roleId: discordId }),
  z.strictObject({ kind: z.literal("grant"), memberId: discordId, roleId: discordId }),
]);
export type Effect = z.output<typeof effect>;
export type EffectResult = z.output<typeof settlement> | { status: "unknown" };

type Bound = Pick<ActionRecord, "sessionId" | "turnId" | "callId" | "interactionId" | "expiresAt">;

/** Bind the channel the requester approved, defaulting to the originating parent. */
export function destination(parent: string, input: Effect) {
  return "roleId" in input ? parent : (input.channelId ?? parent);
}

function operation(input: Effect) {
  return "roleId" in input ? "membership" : input.kind === "announce" ? "communication" : "write";
}

/** Both the approval worker and writer check actor, recipient and explicit target. */
export async function effectPermission(
  scope: Subject,
  input: Effect,
  actor: string,
  check = recheckCapability,
) {
  const grant = "roleId" in input;
  const target = destination(scope.parent, input);
  const permitted =
    !grant ||
    (allowedRole(input.roleId) && input.memberId !== scope.owner && input.memberId !== actor);
  const role =
    grant && (await adminAllowed(actor)) ? "admin" : scope.organizer ? "organizer" : "member";
  const decision = decide(role, "team", operation(input), permitted);
  if (
    decision === "deny" ||
    !(await check(discordAuth({ ...scope, owner: actor }), "organization.write"))
  )
    return "deny";
  if (
    target !== scope.parent &&
    !(await check(
      discordAuth({ ...scope, owner: actor, parent: target, thread: target }),
      "organization.write",
    ))
  )
    return "deny";
  return decision;
}

/** Recheck a previously bound action without requesting another button. */
export async function checkEffect(...args: Parameters<typeof effectPermission>) {
  return (await effectPermission(...args)) !== "deny";
}

/** A changed request starts a new immutable revision with a fresh call ID and explicit review. */
export function effectRequest(scope: Subject, input: Effect, ids: Bound): ActionRequest {
  return {
    sessionId: ids.sessionId,
    turnId: ids.turnId,
    callId: ids.callId,
    interactionId: ids.interactionId,
    expiresAt: ids.expiresAt,
    principalId: scope.owner,
    destination: destination(scope.parent, input),
    provider: "discord",
    tool: "organizer_action",
    revision: 1,
    risk: actionRisk(operation(input)),
    args: input,
  };
}

/** Use an unambiguous heading and a separate preview of the exact new text. */
export function effectPrompt(origin: string, input: Effect) {
  const parent = destination(origin, input);
  switch (input.kind) {
    case "announce":
      return "Post in <#" + parent + "> without mentions\n\n" + input.content;
    case "topic":
      return (
        "Change the topic of <#" +
        parent +
        ">\n\nCurrent topic\n" +
        JSON.stringify(input.previous) +
        "\n\nNew topic\n" +
        JSON.stringify(input.topic)
      );
    case "revoke":
    case "grant":
      return (
        approvalNote("team", operation(input)) +
        (input.kind === "grant" ? "Grant <@&" : "Revoke <@&") +
        input.roleId +
        (input.kind === "grant" ? "> to <@" : "> from <@") +
        input.memberId +
        ">"
      );
  }
}
