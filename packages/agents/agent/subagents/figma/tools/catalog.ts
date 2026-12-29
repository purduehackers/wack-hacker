import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { FIGMA_TOOLS } from "../lib/registry.ts";
import { FIGMA_RUNTIME } from "../lib/runtime.ts";

const FIGMA_TOOL_NAMES = Object.keys(FIGMA_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await FIGMA_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    FIGMA_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = FIGMA_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await FIGMA_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await FIGMA_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await FIGMA_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
