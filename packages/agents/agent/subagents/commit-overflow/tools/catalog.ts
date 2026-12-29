import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { COMMIT_OVERFLOW_TOOLS } from "../lib/registry.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "../lib/runtime.ts";

const COMMIT_OVERFLOW_TOOL_NAMES = Object.keys(COMMIT_OVERFLOW_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await COMMIT_OVERFLOW_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    COMMIT_OVERFLOW_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = COMMIT_OVERFLOW_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await COMMIT_OVERFLOW_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await COMMIT_OVERFLOW_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await COMMIT_OVERFLOW_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
