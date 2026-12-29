/** @fileoverview A tool can choose the payload. Only the gateway can select the destination. */
import { z } from "zod";

import type { ActionRecord, ActionRequest, settlement } from "../agent/lib/approvals.ts";
import { guildId, organizerRole, projectServices } from "./access.ts";
import { channelIds, discordId } from "./policy.ts";
import type { Subject } from "./wire.ts";

const text = z.string().refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value.replaceAll("\n", "")));
export const effect = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("announce"), content: text.trim().min(1).max(1800) }),
  z.strictObject({
    kind: z.literal("topic"),
    previous: text.max(1024),
    topic: text.trim().min(1).max(1024),
  }),
  z.strictObject({ kind: z.literal("revoke"), memberId: discordId, roleId: discordId }),
  z.strictObject({ kind: z.literal("grant"), memberId: discordId, roleId: discordId }),
]);
export type Effect = z.output<typeof effect>;
export type EffectResult = z.output<typeof settlement> | { status: "unknown" };

type Bound = Pick<ActionRecord, "sessionId" | "turnId" | "callId" | "interactionId" | "expiresAt">;

/** An explicit list limits a gateway with broad Discord permissions. */
export function allowedRole(roleId: string) {
  if ([guildId, organizerRole, projectServices].includes(roleId)) return false;
  return channelIds.safeParse(process.env.WACK_GRANT_ROLE_IDS).data?.includes(roleId) ?? false;
}

/** Neither organizer can be the intended beneficiary of a role change. */
export function permittedEffect(scope: Subject, input: Effect, actor: string) {
  return (
    scope.organizer &&
    (!("roleId" in input) ||
      (input.memberId !== scope.owner && actor !== input.memberId && allowedRole(input.roleId)))
  );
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
    destination: scope.parent,
    provider: "discord",
    tool: "organizer_action",
    revision: 1,
    risk: "roleId" in input ? "high-impact" : input.kind === "announce" ? "communication" : "write",
    args: input,
  };
}

/** Use an unambiguous heading and a separate preview of the exact new text. */
export function effectPrompt(parent: string, input: Effect) {
  switch (input.kind) {
    case "announce":
      return "Post in organizer channel " + parent + " without mentions\n\n" + input.content;
    case "topic":
      return (
        "Replace the topic of organizer channel " +
        parent +
        "\n\nCurrent topic\n" +
        JSON.stringify(input.previous) +
        "\n\nNew topic\n" +
        JSON.stringify(input.topic)
      );
    case "revoke":
    case "grant":
      return (
        (input.kind === "grant" ? "Grant role " : "Revoke role ") +
        input.roleId +
        (input.kind === "grant" ? " to member " : " from member ") +
        input.memberId +
        " in Purdue Hackers. This requires another organizer."
      );
  }
}
