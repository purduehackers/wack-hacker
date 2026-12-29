/** @fileoverview An organizer must confirm the current proposal in Discord before verification. */
import { defineDynamic, defineTool } from "eve/tools";

import { recheckCapability } from "../../shared/access.ts";
import { memoryRef } from "../../shared/memory.ts";
import { wireNull } from "../../shared/wire.ts";
import { actionStore } from "../lib/actions.ts";
import { reviewer, reviewSession, verifyMemory } from "../lib/interactions.ts";
import { readReviewQueue } from "../lib/memory/store.ts";

const tool = defineTool({
  availableInSubagents: false,
  description:
    "Ask the requesting organizer to verify a proposed memory in this thread. Supply the exact ID and revision from remember or a pending review. Call with {} to list pending references when asked. The Discord card shows the exact text to this thread. Never claim verification without a confirmed receipt.",
  inputSchema: memoryRef
    .partial()
    .refine((input) => !!input.id === (input.revision !== undefined), {
      path: ["revision"],
      message: "Supply both ID and revision, or neither to list pending items.",
    }),
  approval: {
    async request({ session, toolInput }) {
      if (
        !toolInput ||
        !reviewer(session) ||
        !(await recheckCapability(session.auth.current, "memory.review"))
      )
        return "denied";
      return toolInput.id ? "user-approval" : "not-applicable";
    },
    response({ request, response }) {
      const actor = response.principal;
      return actor.authenticator === "discord" &&
        actor.principalType === "user" &&
        actor.principalId === request.principal?.principalId &&
        actor.attributes.approvalInteraction === request.interactionId
        ? { status: "allowed" }
        : { status: "rejected", reason: "Use the requester’s Discord review buttons." };
    },
  },
  async execute(input, ctx) {
    const ref = memoryRef.safeParse(input).data;
    if (ref) return verifyMemory(ctx.session, ctx.callId, ref, ctx.abortSignal);
    const scope = reviewer(ctx.session);
    if (
      !scope ||
      !(await recheckCapability(ctx.session.auth.current, "memory.review")) ||
      ctx.abortSignal.aborted
    )
      return { status: "failed" } as const;
    const entries = await readReviewQueue(scope);
    if (!entries) return { status: "failed" } as const;
    return {
      status: "pending",
      candidates: entries.map(({ id, revision, kind }) => ({ id, revision, kind })),
    } as const;
  },
});

export default defineDynamic(async ({ session, turn, memo }) => {
  if (
    process.env.WACK_MEMORY_REVIEW !== "1" ||
    session.parent ||
    session.schedule ||
    !reviewSession(session.auth) ||
    !actionStore()
  )
    return wireNull;
  const current = session.auth.current;
  if (current?.attributes.organizer === "true") return tool;
  // The discovery check lasts one turn. Execution and button handling refresh it independently.
  const eligible = await memo([turn?.id, current?.principalId], () =>
    recheckCapability(current, "memory.review"),
  );
  return eligible ? tool : wireNull;
});
