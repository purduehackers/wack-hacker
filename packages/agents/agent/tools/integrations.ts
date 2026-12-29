/** @fileoverview Expose authorized provider operations to the root without loading hundreds of schemas into every model request. */
import type { SessionAuthContext } from "eve/context";
import { defineDynamic, defineTool } from "eve/tools";

import { INTEGRATION_DOMAINS } from "../lib/catalog/domains.ts";
import { qualifiedName } from "../lib/catalog/names.ts";
import { proposalSchema } from "../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../lib/serialization.ts";

/** Derive permissions on each call. Eve checks the same runtime again when a deferred operation resumes. */
export async function integrationTools(current: SessionAuthContext | null | undefined) {
  const catalogs = await Promise.all(
    INTEGRATION_DOMAINS.map(async (domain) => {
      if (!domain.discoverable(current)) return [];
      const operations = await domain.visibleToolNames(current);
      return operations.map((name) => {
        const spec = domain.spec(name);
        return [
          qualifiedName(domain.name, name),
          defineTool({
            availableInSubagents: false,
            deferred: true,
            description: spec.description,
            inputSchema: proposalSchema(spec),
            approval: {
              request: async (ctx) => await domain.approval(name, ctx),
              response: async (ctx) => await domain.approvalResponse(name, ctx),
            },
            execute: async (input, ctx) =>
              guardToolExecution(async () => await domain.execute(name, input, ctx)),
          }),
        ] as const;
      });
    }),
  );
  return Object.fromEntries(catalogs.flat());
}

export default defineDynamic(async (ctx) => {
  if (ctx.session.parent) return {};
  return await integrationTools(ctx.session.auth.current);
});
