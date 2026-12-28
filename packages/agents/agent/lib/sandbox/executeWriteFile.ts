import type { WorkflowToolContext } from "eve/tools";

import {
  replaceWorkspaceFile,
  resolveWorkspace,
  type WorkspaceFileInput,
} from "./workflow-steps.ts";

/** Resolve the target once so a resumed call cannot write into a replacement generation. */
export async function executeWriteFile(input: WorkspaceFileInput, ctx: WorkflowToolContext) {
  "use workflow";
  const reference = await resolveWorkspace(ctx);
  return replaceWorkspaceFile(reference, input, ctx);
}
