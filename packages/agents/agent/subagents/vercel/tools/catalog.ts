import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { VERCEL_TOOLS } from "../lib/registry.ts";
import { VERCEL_RUNTIME } from "../lib/runtime.ts";

const VERCEL_TOOL_NAMES = Object.keys(VERCEL_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await VERCEL_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    VERCEL_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = VERCEL_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await VERCEL_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await VERCEL_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await VERCEL_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
