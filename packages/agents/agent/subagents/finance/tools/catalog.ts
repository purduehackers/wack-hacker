import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { FINANCE_TOOLS } from "../lib/registry.ts";
import { FINANCE_RUNTIME } from "../lib/runtime.ts";

const FINANCE_TOOL_NAMES = Object.keys(FINANCE_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await FINANCE_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    FINANCE_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = FINANCE_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await FINANCE_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await FINANCE_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await FINANCE_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
