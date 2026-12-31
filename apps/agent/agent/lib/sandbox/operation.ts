/** @fileoverview A checkpointed call can repeat inside its original workflow run. */

import { createHash } from "node:crypto";

import { panic } from "better-result";
import type { SandboxSessionContext } from "eve/sandbox/provider";
import { z } from "zod";

import { limits } from "./snapshot.ts";

export const operationLimits = {
  count: 512,
  bytes: 16 * 1024 * 1024,
  resultBytes: 3 * 1024 * 1024 + 1024,
};
export const commandResultSchema = z.strictObject({
  exitCode: z.int(),
  stdout: z.string().max(limits.outputBytes),
  stderr: z.string().max(limits.outputBytes),
});
export const writeResultSchema = z.strictObject({
  existed: z.boolean(),
  path: z.string().max(limits.pathBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export const operationResultSchema = z.union([commandResultSchema, writeResultSchema]);
export type OperationResult = z.output<typeof operationResultSchema>;
export interface OperationIdentity {
  readonly key: string;
  readonly owner: string;
}
export interface RecordedOperation extends OperationIdentity {
  readonly fingerprint: string;
}
export interface WorkspaceReference {
  readonly scope: string;
  readonly generation: string;
}

/** Match the digest that the sandbox exposes for write preconditions. */
export function hash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Use the authenticated owner for durable files and the original call for each receipt. */
export function workspaceOwner(session: SandboxSessionContext["session"]) {
  const { initiator, current, steeredBy } = session.auth;
  if (
    !current ||
    current.authenticator !== "discord" ||
    current.principalType !== "user" ||
    current.principalId !== initiator?.principalId ||
    current.attributes.guildId !== initiator.attributes.guildId ||
    steeredBy?.length ||
    session.parent
  )
    return panic("Missing workspace owner");
  return personalWorkspace(current);
}

/** Use the same requester scope for Eve staging and late Discord attachments. */
export function personalWorkspace(current: {
  principalId: string;
  attributes: Readonly<Record<string, string | readonly string[]>>;
}) {
  return JSON.stringify([
    "personal",
    process.env.DISCORD_BOT_CLIENT_ID,
    current.attributes.guildId,
    current.principalId,
  ]);
}

/** The hash also accepts a legacy session key when resuming an old checkpoint. */
export function workspaceScope(sessionId: string): string {
  if (!sessionId) return panic("Missing workspace session ID");
  return hash(JSON.stringify(["wack-durable-bash-v2", sessionId]));
}

/** Another run can claim the same checkpoint. Keep the owner separate so a duplicate cannot publish twice. */
export function operationIdentity(call: {
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  workflowRunId: string;
}): OperationIdentity {
  if (!call.sessionId || !call.turnId || !call.callId || !call.toolName || !call.workflowRunId)
    return panic("Workspace operation requires trusted workflow call coordinates");
  return {
    key: hash(
      JSON.stringify([
        "workspace-operation-v2",
        call.sessionId,
        call.turnId,
        call.callId,
        call.toolName,
      ]),
    ),
    owner: hash(JSON.stringify(["workspace-owner-v2", call.workflowRunId])),
  };
}

/** Fingerprint the effective inputs without storing shell source or environment values. */
export function operationPayload(
  identity: OperationIdentity,
  kind: string,
  payload: z.JSONType,
): RecordedOperation {
  return {
    ...identity,
    fingerprint: hash(JSON.stringify(["workspace-payload-v2", kind, payload])),
  };
}
