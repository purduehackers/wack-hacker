/** @fileoverview Pin the session generation before any mutation so retries target the original workspace. */

import type { WorkflowStepToolContext } from "eve/tools";
import { getWorkflowMetadata } from "eve/workflow";

import type { PinnedWorkspace } from "./effects.ts";
import * as service from "./workflow-service.ts";

export interface WorkspaceFileInput {
  filePath: string;
  content: string;
  expectedSha256: string;
}

/** The workflow checkpoints this reference before the next step runs. */
export async function resolveWorkspace(ctx: WorkflowStepToolContext) {
  "use step";
  return service.resolveWorkspace(ctx);
}

/** Only the runtime can supply the run ID that owns the receipt. */
export async function runWorkspaceCommand(
  reference: PinnedWorkspace,
  input: { command: string },
  ctx: WorkflowStepToolContext,
) {
  "use step";
  return service.runWorkspaceCommand(reference, input, ctx, getWorkflowMetadata().workflowRunId);
}

/** A second workflow claiming the same tool call cannot overwrite a prior write. */
export async function replaceWorkspaceFile(
  reference: PinnedWorkspace,
  input: WorkspaceFileInput,
  ctx: WorkflowStepToolContext,
) {
  "use step";
  return service.replaceWorkspaceFile(reference, input, ctx, getWorkflowMetadata().workflowRunId);
}
