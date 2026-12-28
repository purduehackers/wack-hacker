import { AuditDecision } from "@repo/shared/db/enums";
import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { defineHook } from "eve/hooks";

import { hookEventId } from "../telemetry.ts";
import { requirePrincipal } from "./principal.ts";
import { getAuditStore } from "./stores.ts";
import type { CapabilityDescriptor } from "./types.ts";

export interface DomainAuditHookAdapter<N extends string> {
  readonly descriptorForTool: (name: N) => CapabilityDescriptor;
  readonly domain: string;
  readonly isToolName: (value: string) => value is N;
  readonly label: string;
  readonly redactInput?: boolean;
}

/** Record each request for a tool in this domain before the policy decision. */
export function defineDomainAuditHook<N extends string>(adapter: DomainAuditHookAdapter<N>) {
  return defineHook({
    events: {
      async "call.requested"(event, ctx) {
        const { capability, input, inputRef } = event.data;
        if (capability.kind !== "tool" || !adapter.isToolName(capability.name)) return;
        const principal = requirePrincipal(ctx.session.auth.current);
        if (Result.isError(principal)) return;

        const recorded = await getAuditStore().record({
          id: hookEventId(ctx),
          at: ctx.now,
          principal: principal.value,
          delegate: adapter.domain,
          tool: capability.name,
          risk: adapter.descriptorForTool(capability.name).risk,
          input: adapter.redactInput || inputRef !== undefined ? { redacted: true } : input,
          decision: AuditDecision.Requested,
        });
        if (Result.isError(recorded)) {
          console.warn(
            `${adapter.label} action audit hook unavailable`,
            serializeError(recorded.error),
          );
        }
      },
    },
  });
}
