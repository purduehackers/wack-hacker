import { defineDynamic, defineTool } from "eve/tools";

import { proposalSchema } from "../../../lib/policy/approval-copy.ts";
import { guardToolExecution } from "../../../lib/serialization.ts";
import { CLOUDFLARE_TOOLS } from "../lib/registry.ts";
import { CLOUDFLARE_RUNTIME } from "../lib/runtime.ts";

const CLOUDFLARE_TOOL_NAMES = Object.keys(CLOUDFLARE_TOOLS);

export default defineDynamic(async (ctx) => {
  const visibleNames = await CLOUDFLARE_RUNTIME.visibleToolNames(
    ctx.session.auth.current,
    CLOUDFLARE_TOOL_NAMES,
  );
  return Object.fromEntries(
    visibleNames.map((toolName) => {
      const spec = CLOUDFLARE_TOOLS[toolName];
      return [
        toolName,
        defineTool({
          description: spec.description,
          inputSchema: proposalSchema(spec),
          approval: {
            request: async (approvalCtx) =>
              await CLOUDFLARE_RUNTIME.approvalForTool(toolName, approvalCtx),
            response: async (approvalCtx) =>
              await CLOUDFLARE_RUNTIME.approvalResponseForTool(toolName, approvalCtx),
          },
          execute: async (input, toolCtx) =>
            guardToolExecution(
              async () => await CLOUDFLARE_RUNTIME.executeTool(toolName, input, toolCtx),
            ),
        }),
      ];
    }),
  );
});
