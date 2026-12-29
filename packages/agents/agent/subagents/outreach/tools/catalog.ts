import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { OUTREACH_TOOLS } from "../lib/registry.ts";
import { OUTREACH_RUNTIME } from "../lib/runtime.ts";

const OUTREACH_TOOL_NAMES = Object.keys(OUTREACH_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await OUTREACH_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    OUTREACH_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = OUTREACH_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await OUTREACH_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await OUTREACH_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await OUTREACH_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
