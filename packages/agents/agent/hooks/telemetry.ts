/** Report the lifecycle of root turns and their agent calls. The usage hook records spend. */

import { call } from "eve/events";
import { defineHook } from "eve/hooks";

import { countAgentEvent, logAgentEvent, type TelemetryAttributes } from "../lib/telemetry.ts";

function recordDelegation(attributes: TelemetryAttributes): void {
  countAgentEvent("agent.delegation", attributes);
  logAgentEvent("agent.delegation", attributes);
}

export default defineHook({
  events: {
    "call.requested"(event) {
      const { capability } = event.data;
      if (capability.kind !== "agent") return;
      recordDelegation({
        delegate: capability.name,
        remote: capability.remote ?? false,
        status: "called",
      });
    },
    "call.settled"(event, ctx) {
      const delegate = call(ctx.view, event.data.callId);
      if (delegate?.kind !== "agent") return;
      recordDelegation({ delegate: delegate.name, status: event.data.outcome });
    },
    "turn.settled"(event, ctx) {
      countAgentEvent("agent.turn", { status: event.data.outcome, agent: ctx.agent.name });
    },
  },
});
