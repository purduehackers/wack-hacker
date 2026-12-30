/** @fileoverview An organizer must confirm the current proposal in Discord before verification. */

import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";

import { recheckCapability } from "../../lib/access.ts";
import { actionStore } from "../../lib/actions.ts";
import { mayDecide } from "../../lib/approvals.ts";
import { mutation, reviewInput } from "../../lib/memory/changes.ts";
import { restSourceCheck } from "../../lib/memory/discord.ts";
import { validReviewRefs } from "../../lib/memory/recall.ts";
import { readReviewQueue } from "../../lib/memory/store.ts";
import { actionRisk, decide } from "../../lib/policy.ts";
import { wireNull } from "../../lib/wire.ts";
import { toolApproval } from "../lib/interaction-policy.ts";
import { reviewer, reviewSession, verifyMemory } from "../lib/memory-interaction.ts";
import { receiptOutput } from "../lib/receipt.ts";

const tool = defineTool({
  description:
    "Use {} to list pending references or list=verified or disputed to find current references. Supply the exact ID and revision to request verification. Include decision=dispute to pause a verified memory, resolve to restore a disputed one, or revoke to remove a verified or disputed one. Ask when the target is ambiguous. The requesting organizer must confirm the specific change on its Discord card. Never claim a change without a confirmed receipt.",
  inputSchema: reviewInput,
  approval: {
    async request({ session, toolInput }) {
      const scope = reviewer(session);
      if (
        !toolInput ||
        !reviewInput.safeParse(toolInput).success ||
        !scope ||
        !(await recheckCapability(session.auth.current, "memory.review"))
      )
        return "denied";
      return toolApproval(
        decide(scope.organizer ? "organizer" : "member", "team", toolInput.id ? "write" : "read"),
      );
    },
    response({ request, response }) {
      const actor = response.principal;
      return actor.authenticator === "discord" &&
        actor.principalType === "user" &&
        request.principal &&
        mayDecide(
          { principalId: request.principal.principalId, risk: actionRisk("write") },
          actor.principalId,
        ) &&
        actor.attributes.approvalInteraction === request.interactionId
        ? { status: "allowed" }
        : { status: "rejected", reason: "Use the requester’s Discord review buttons." };
    },
  },
  async execute(input, ctx) {
    const ref = mutation.safeParse(input).data;
    if (ref) return verifyMemory(ctx.session, ctx.callId, ref, ctx.abortSignal);
    const scope = reviewer(ctx.session);
    if (
      !scope ||
      !reviewInput.safeParse(input).success ||
      !(await recheckCapability(ctx.session.auth.current, "memory.review")) ||
      ctx.abortSignal.aborted
    )
      return { status: "failed" } as const;
    const status = input.list ?? "pending";
    const entries = await readReviewQueue(scope, undefined, status);
    if (!entries) return { status: "failed" } as const;
    const visible = await validReviewRefs(
      scope,
      entries,
      restSourceCheck(scope),
      undefined,
      status,
    );
    if (Result.isError(visible) || ctx.abortSignal.aborted) return { status: "failed" } as const;
    return {
      status,
      candidates: entries
        .filter(({ id, revision }) =>
          visible.value.some((ref) => ref.id === id && ref.revision === revision),
        )
        .map(({ id, revision, kind }) => ({ id, revision, kind })),
    } as const;
  },
  toModelOutput(output) {
    if ("candidates" in output) return { type: "json", value: output };
    return receiptOutput(output);
  },
});

export default defineDynamic(async ({ session, turn, memo }) => {
  if (session.parent || session.schedule || !reviewSession(session.auth) || !actionStore())
    return wireNull;
  const current = session.auth.current;
  if (current?.attributes.organizer === "true") return tool;
  // The discovery check lasts one turn. Execution and button handling refresh it independently.
  const eligible = await memo([turn?.id, current?.principalId], () =>
    recheckCapability(current, "memory.review"),
  );
  return eligible ? tool : wireNull;
});
