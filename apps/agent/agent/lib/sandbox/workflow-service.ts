/**
 * @fileoverview The first step checkpoints the generation and revision before a command runs.
 * The second publishes a private filesystem and an immutable receipt in one transaction.
 */
import { Result } from "better-result";
import type { WorkflowStepToolContext } from "eve/tools";

import { recheckCapability } from "../../../lib/access.ts";
import { toSandbox } from "./boundary.ts";
import { authorized, denied, runOperation, type PinnedWorkspace } from "./effects.ts";
import { workspaceStore } from "./environment.ts";
import { InvalidInput } from "./failure.ts";
import {
  commandResultSchema,
  writeResultSchema,
  workspaceOwner,
  workspaceScope,
} from "./operation.ts";
import type { WorkspaceFileInput } from "./workflow-steps.ts";

function invalid(issue: string) {
  return new InvalidInput({ subject: "workspace operation", issues: [issue] });
}

async function allowed(ctx: WorkflowStepToolContext) {
  return (
    !ctx.session.schedule &&
    !ctx.session.parent &&
    authorized(ctx) &&
    (await recheckCapability(ctx.session.auth.current, "workspace.virtual")) &&
    !ctx.abortSignal.aborted
  );
}

/** Eve opens the session sandbox on the first call, including any authored seeds. */
export async function resolveWorkspace(ctx: WorkflowStepToolContext): Promise<PinnedWorkspace> {
  if (!["bash", "write_file"].includes(ctx.toolName) || !(await allowed(ctx)))
    return toSandbox(Result.err(denied()));
  await ctx.getSandbox();
  return toSandbox(await workspaceStore().reference(workspaceScope(workspaceOwner(ctx.session))));
}

/** Always return the recorded command output to the workflow, even after a lost commit response. */
export async function runWorkspaceCommand(
  reference: PinnedWorkspace,
  input: { command: string },
  ctx: WorkflowStepToolContext,
  workflowRunId: string,
) {
  if (!(await allowed(ctx))) return toSandbox(Result.err(denied()));
  const result = await toSandbox(
    await runOperation(workspaceStore(), reference, { tool: "bash", input }, ctx, workflowRunId),
  );
  const output = commandResultSchema.safeParse(result);
  if (!output.success) return toSandbox(Result.err(invalid("Malformed command receipt.")));
  return { status: "completed", ...output.data };
}

/** File replacement uses the digest observed by the caller and checks it again before writing. */
export async function replaceWorkspaceFile(
  reference: PinnedWorkspace,
  input: WorkspaceFileInput,
  ctx: WorkflowStepToolContext,
  workflowRunId: string,
) {
  if (!(await allowed(ctx))) return toSandbox(Result.err(denied()));
  const result = await toSandbox(
    await runOperation(
      workspaceStore(),
      reference,
      { tool: "write_file", input },
      ctx,
      workflowRunId,
    ),
  );
  const output = writeResultSchema.safeParse(result);
  if (!output.success) return toSandbox(Result.err(invalid("Malformed file receipt.")));
  return output.data;
}
