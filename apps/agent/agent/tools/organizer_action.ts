/** @fileoverview One typed entry point for explicitly approved changes to the approved Discord destination. */

import { defineDynamic, defineTool } from "eve/tools";

import { sessionCapability } from "../../lib/access.ts";
import { actionStore } from "../../lib/actions.ts";
import { effect, effectPermission } from "../../lib/effects.ts";
import { wireNull } from "../../lib/wire.ts";
import { effectDecision, effectReceipt, effectScope } from "../lib/effect-interaction.ts";
import { toolApproval } from "../lib/interaction-policy.ts";
import { receiptOutput } from "../lib/receipt.ts";

const tool = defineTool({
  description:
    "Only on an explicit request to act. Post an exact announcement without mentions to channelId (defaults to this parent), update its topic if the supplied previous topic still matches, or grant or revoke a non-privileged role to another member. The first two require the requester's button. A role change requires a distinct second admin. Report success only for confirmed. Never repeat an unknown result.",
  inputSchema: effect,
  approval: {
    async request({ session, toolInput, abortSignal }) {
      const scope = effectScope(session);
      if (!scope || !toolInput || abortSignal.aborted) return "denied";
      return toolApproval(await effectPermission(scope, toolInput, scope.owner));
    },
    async response({ session, request, response }) {
      const accepted = await effectDecision(
        {
          sessionId: session.id,
          turnId: session.turn.id,
          callId: request.callId,
          interactionId: request.interactionId,
        },
        request.principal,
        response.principal,
        response.decision,
        request.toolInput,
      );
      return accepted
        ? { status: "allowed" }
        : { status: "rejected", reason: "Use the current Discord approval buttons." };
    },
  },
  execute(input, ctx) {
    return effectReceipt(ctx.session, ctx.callId, input, ctx.abortSignal);
  },
  toModelOutput: receiptOutput,
});

export default defineDynamic(({ session }) =>
  !session.parent &&
  !session.schedule &&
  sessionCapability(session.auth, "organization.write") &&
  actionStore()
    ? tool
    : wireNull,
);
