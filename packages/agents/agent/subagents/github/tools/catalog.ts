import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { GITHUB_TOOLS } from "../lib/registry.ts";
import { GITHUB_RUNTIME } from "../lib/runtime.ts";

const GITHUB_TOOL_NAMES = Object.keys(GITHUB_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await GITHUB_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    GITHUB_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = GITHUB_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await GITHUB_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await GITHUB_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await GITHUB_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
