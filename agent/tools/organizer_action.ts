/** @fileoverview One typed entry point for explicitly approved changes to the current organizer room. */
import { defineDynamic, defineTool } from "eve/tools";

import { sessionCapability } from "../../shared/access.ts";
import { effect } from "../../shared/effects.ts";
import { receiptOutput } from "../../shared/receipt.ts";
import { wireNull } from "../../shared/wire.ts";
import { actionStore } from "../lib/actions.ts";
import {
  effectCheck,
  effectDecision,
  effectReceipt,
  effectScope,
} from "../lib/effect-interaction.ts";

const tool = defineTool({
  availableInSubagents: false,
  description:
    "Only on an explicit request to act. Post an exact announcement without mentions to the current organizer parent, update its topic if the supplied previous topic still matches, or grant a configured non-privileged role to another member. The first two require the requester's button. A role grant requires a distinct second organizer. Report success only for confirmed. Never repeat an unknown result.",
  inputSchema: effect,
  approval: {
    async request({ session, toolInput, abortSignal }) {
      const scope = effectScope(session);
      if (
        !scope ||
        !toolInput ||
        abortSignal.aborted ||
        !(await effectCheck(scope, toolInput)(scope.owner))
      )
        return "denied";
      return "user-approval";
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
