/** @fileoverview Record direct attempts that never reach a provider, including cancelled approvals. */
import { AuditDecision } from "@repo/shared/db/enums";
import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { defineHook } from "eve/hooks";

import { INTEGRATION_DOMAINS } from "../lib/catalog/domains.ts";
import { requirePrincipal } from "../lib/policy/principal.ts";
import { getAuditStore } from "../lib/policy/stores.ts";
import { hookEventId } from "../lib/telemetry.ts";

export default defineHook({
  events: {
    async "call.requested"({ data: { capability } }, ctx) {
      if (ctx.session.parent || capability.kind !== "tool") return;
      const [provider, operation, extra] = capability.name.split("__");
      if (!operation || extra !== undefined) return;
      const domain = INTEGRATION_DOMAINS.find((entry) => entry.name === provider);
      if (!domain || !Object.hasOwn(domain.tools, operation)) return;
      const principal = requirePrincipal(ctx.session.auth.current);
      if (Result.isError(principal)) return;

      // Only the provider runtime can safely project credential-bearing arguments.
      const recorded = await getAuditStore().record({
        id: hookEventId(ctx),
        at: ctx.now,
        principal: principal.value,
        delegate: domain.name,
        tool: operation,
        risk: domain.descriptor(operation).risk,
        input: { redacted: true },
        decision: AuditDecision.Requested,
      });
      if (Result.isError(recorded)) {
        console.warn("Provider request audit unavailable", serializeError(recorded.error));
      }
    },
  },
});
