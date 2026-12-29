import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { SENTRY_TOOLS } from "../lib/registry.ts";
import { SENTRY_RUNTIME } from "../lib/runtime.ts";

const SENTRY_TOOL_NAMES = Object.keys(SENTRY_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await SENTRY_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    SENTRY_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = SENTRY_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await SENTRY_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await SENTRY_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await SENTRY_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
