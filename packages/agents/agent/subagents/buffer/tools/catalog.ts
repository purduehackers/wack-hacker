import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { BUFFER_TOOLS } from "../lib/registry.ts";
import { BUFFER_RUNTIME } from "../lib/runtime.ts";

const BUFFER_TOOL_NAMES = Object.keys(BUFFER_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await BUFFER_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    BUFFER_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = BUFFER_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await BUFFER_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await BUFFER_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await BUFFER_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
