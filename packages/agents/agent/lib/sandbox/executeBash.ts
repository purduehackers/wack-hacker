import type { WorkflowToolContext } from "eve/tools";

import { resolveWorkspace, runWorkspaceCommand } from "./workflow-steps.ts";

/** Eve replays the same checkpoint when a worker loses the command response. */
export async function executeBash(input: { command: string }, ctx: WorkflowToolContext) {
  "use workflow";
  const reference = await resolveWorkspace(ctx);
  return runWorkspaceCommand(reference, input, ctx);
}
