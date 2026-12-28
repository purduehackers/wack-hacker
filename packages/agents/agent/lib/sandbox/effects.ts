/** @fileoverview Publish the workspace and its immutable receipt in the same transaction. */
import { posix } from "node:path";

import { InvalidInput, Unauthenticated } from "@repo/shared/errors";
import { Result } from "better-result";
import type { WorkflowStepToolContext } from "eve/tools";

import { canDiscoverDurableWorkspace } from "./access.ts";
import {
  hash,
  operationIdentity,
  operationPayload,
  workspaceScope,
  type OperationResult,
  type RecordedOperation,
  type WorkspaceReference,
} from "./operation.ts";
import { protectedPath } from "./session.ts";
import { runShell } from "./shell.ts";
import {
  capture,
  isPersistentPath,
  limits,
  restore,
  type Snapshot,
  type WorkspaceFs,
} from "./snapshot.ts";
import type { WorkspaceFailure, WorkspaceStore } from "./store.ts";
import type { WorkspaceFileInput } from "./workflow-steps.ts";

export interface PinnedWorkspace extends WorkspaceReference {
  readonly revision: number;
}

type Caller = Pick<WorkflowStepToolContext, "session" | "abortSignal" | "callId" | "toolName">;

/** Recheck the real caller and all steering principals on both sides of the checkpoint. */
export function authorized(ctx: Caller) {
  return (
    canDiscoverDurableWorkspace(ctx.session.auth) &&
    Boolean(ctx.session.id && ctx.session.turn.id && ctx.callId) &&
    !ctx.abortSignal.aborted
  );
}

/** Keep denied responses independent of the existence of a workspace or receipt. */
export function denied() {
  return new Unauthenticated({
    reason: "Workspace commands require an authorized organizer and a valid workflow call.",
  });
}

function invalid(issue: string) {
  return new InvalidInput({ subject: "workspace operation", issues: [issue] });
}

function protectedEntries(snapshot: Snapshot) {
  return JSON.stringify(snapshot.entries.filter((entry) => protectedPath(entry.path)));
}

function identity(ctx: Caller, workflowRunId: string) {
  return operationIdentity({
    sessionId: ctx.session.id,
    turnId: ctx.session.turn.id,
    callId: ctx.callId,
    toolName: ctx.toolName,
    workflowRunId,
  });
}

async function replaceFile(fs: WorkspaceFs, input: WorkspaceFileInput) {
  const { filePath, content, expectedSha256 } = input;
  const path = posix.resolve("/workspace", filePath.replace(/^\$HOME(?=\/|$)/u, "/home/wack"));
  if (
    !filePath ||
    !isPersistentPath(path) ||
    protectedPath(path) ||
    Buffer.byteLength(path) > limits.pathBytes ||
    Buffer.byteLength(content) > limits.fileBytes
  )
    return Result.err(invalid("Invalid workspace destination or oversized file."));
  const existed = await fs.exists(path);
  const actual = existed ? hash(await fs.readFileBuffer(path)) : "missing";
  if (actual !== expectedSha256)
    return Result.err(
      invalid(
        "File changed. Check sha256sum before replacing it. Use missing only for a new file.",
      ),
    );
  await fs.mkdir(posix.dirname(path), { recursive: true });
  await fs.writeFile(path, content);
  return Result.ok({ existed, path, sha256: hash(content) });
}

type Action =
  | { tool: "bash"; input: { command: string } }
  | { tool: "write_file"; input: WorkspaceFileInput };

function operation(ctx: Caller, workflowRunId: string, action: Action): RecordedOperation {
  const id = identity(ctx, workflowRunId);
  if (action.tool === "bash")
    return operationPayload(id, "run", [action.input.command, "/workspace", []]);
  const { filePath, content, expectedSha256 } = action.input;
  return operationPayload(id, "replace", [filePath, hash(content), expectedSha256]);
}

/** Replay precedes the revision check. A later successful call cannot erase this call's receipt. */
export async function runOperation(
  store: WorkspaceStore,
  reference: PinnedWorkspace,
  action: Action,
  ctx: Caller,
  workflowRunId: string,
): Promise<Result<OperationResult, InvalidInput | Unauthenticated | WorkspaceFailure>> {
  if (
    !authorized(ctx) ||
    ctx.toolName !== action.tool ||
    !workflowRunId ||
    reference.scope !== workspaceScope(ctx.session.id)
  )
    return Result.err(denied());
  const current = await store.read(reference.scope, reference.generation);
  if (Result.isError(current)) return Result.err(current.error);
  const request = operation(ctx, workflowRunId, action);
  const previous = await store.receipt(reference, request);
  if (Result.isError(previous)) return Result.err(previous.error);
  if (previous.value !== undefined) return Result.ok(previous.value);
  if (current.value.revision !== reference.revision)
    return Result.err(
      invalid("Workspace changed after the call began. Inspect it before trying again."),
    );
  const before = current.value.snapshot;
  const files = await restore(before);
  if (Result.isError(files)) return Result.err(files.error);
  const effect: Result<OperationResult, InvalidInput> =
    action.tool === "bash"
      ? await runShell(files.value, {
          command: action.input.command,
          workingDirectory: "/workspace",
          signal: ctx.abortSignal,
        })
      : Result.flatten(
          await Result.tryPromise({
            try: () => replaceFile(files.value, action.input),
            catch: () => invalid("The filesystem refused the replacement."),
          }),
        );
  if (Result.isError(effect)) return Result.err(effect.error);
  const snapshot = await capture(files.value);
  if (Result.isError(snapshot)) return Result.err(snapshot.error);
  if (protectedEntries(snapshot.value) !== protectedEntries(before))
    return Result.err(
      invalid(
        "Staged attachments and instructions are read-only. Copy the file before editing it.",
      ),
    );
  if (ctx.abortSignal.aborted) return Result.err(invalid("Cancelled before commit."));
  return store.commitOperation(current.value, snapshot.value, request, effect.value);
}
