import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { LINEAR_TOOLS } from "../lib/registry.ts";
import { LINEAR_RUNTIME } from "../lib/runtime.ts";

const LINEAR_TOOL_NAMES = Object.keys(LINEAR_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await LINEAR_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    LINEAR_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = LINEAR_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await LINEAR_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await LINEAR_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await LINEAR_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
