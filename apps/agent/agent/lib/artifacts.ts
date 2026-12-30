/** @fileoverview Keep file bytes out of model messages and bind every receipt to the authenticated turn. */

import { posix } from "node:path";

import type { Client } from "@libsql/client";
import { Result } from "better-result";
import { calls, type CallObservation, type SessionView } from "eve/events";
import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability } from "../../lib/access.ts";
import { artifacts, staged, stageFiles, type OutputFile } from "../../lib/artifacts.ts";
import { database } from "../../lib/database.ts";
import { subject } from "../../lib/wire.ts";
import { runNative, organizerComputer } from "./sandbox/native.ts";
import { hash, workspaceOwner, workspaceScope } from "./sandbox/operation.ts";
import { WorkspaceStore } from "./sandbox/store.ts";

export const publication = z.strictObject({
  filePath: z
    .string()
    .max(512)
    .regex(
      /^\/(?:workspace|wack\/projects\/[\w][\w.-]{0,99})\/(?:[\w-]+\/)*[\w-]{1,85}\.(?:txt|md|csv|json|png|jpg|jpeg|webp|gif|pdf|mp4|webm|mp3|wav)$/iu,
    ),
  sha256: z.hash("sha256"),
  description: z.string().trim().min(1).max(500),
});

export const virtualPublication = publication.extend({
  filePath: publication.shape.filePath.startsWith("/workspace/"),
});

/** Never resolve links or take data from uploads, shell roots, other workspaces or the host. */
export async function workspaceFiles(
  input: z.output<typeof publication>,
  session: string,
  db: Client,
) {
  if (!virtualPublication.safeParse(input).success || !session) return [];
  const store = new WorkspaceStore(db);
  const key = workspaceScope(session);
  const pinned = await store.reference(key);
  if (Result.isError(pinned)) return [];
  const current = await store.read(key, pinned.value.generation);
  if (Result.isError(current) || current.value.revision !== pinned.value.revision) return [];
  const file = current.value.snapshot.entries.find((x) => x.path === input.filePath);
  if (file?.kind !== "file" || file.mode & 0o111) return [];
  const bytes = Buffer.from(file.data, "base64");
  if (hash(bytes) !== input.sha256) return [];
  return [{ name: posix.basename(input.filePath), description: input.description, bytes }];
}

/** Both tools require a live member session with permission to create files in the reply. */
export function artifactSession(session: DynamicContext["session"]) {
  return !session.schedule && !session.parent && sessionCapability(session.auth, "public.create");
}

type Caller = Pick<ToolContext, "session" | "callId" | "abortSignal" | "toolName">;

/** Use the same turn, workspace lock and delivery path for both kinds of file. */
export async function publishArtifact(
  input: z.output<typeof publication>,
  ctx: Caller,
  services?: Parameters<typeof runNative>[2],
) {
  const native = input.filePath.startsWith("/wack/projects/");
  return prepareArtifact(
    ctx,
    async (db) => {
      if (!publication.safeParse(input).success) return [];
      if (!native) return workspaceFiles(input, workspaceOwner(ctx.session), db);
      const [, , , project, ...parts] = input.filePath.split("/");
      if (!project) return [];
      const result = await runNative(
        { task: { kind: "export", project, path: parts.join("/"), sha256: input.sha256 } },
        ctx,
        services ?? { db, recheck: recheckCapability },
      );
      if (
        !("bytes" in result) ||
        !Buffer.isBuffer(result.bytes) ||
        hash(result.bytes) !== input.sha256
      )
        return [];
      return [
        {
          name: posix.basename(input.filePath),
          description: input.description,
          bytes: result.bytes,
        },
      ];
    },
    services?.db,
    services?.recheck,
    native,
  );
}

/** A staged result proves only that the gateway can fetch the file, never Discord delivery. */
export async function prepareArtifact(
  ctx: Caller,
  create: (db: Client) => Promise<OutputFile[]>,
  db = database(),
  check = recheckCapability,
  native = false,
) {
  const unavailable = { status: "unavailable" } as const;
  const { session, toolName, abortSignal } = ctx;
  const current = session.auth.current;
  const workspace = native ? "native" : toolName === "publish_artifact";
  if (
    !db ||
    !current ||
    !artifactSession(session) ||
    (!workspace && toolName !== "render_chart" && toolName !== "commit_overflow_pfp") ||
    !ctx.callId
  )
    return unavailable;
  const origin = subject.safeParse({
    source: session.turn.metadata?.source,
    owner: current.principalId,
    parent: current.attributes.channelId,
    thread: current.attributes.threadId,
    organizer: current.attributes.organizer === "true",
  }).data;
  const eligible = async () =>
    !abortSignal.aborted &&
    artifactSession(session) &&
    (!workspace ||
      (native
        ? !!organizerComputer(session.auth) &&
          (await check(current, "workspace.native")) &&
          (await check(current, "organization.read"))
        : sessionCapability(session.auth, "workspace.virtual") &&
          (await check(current, "workspace.virtual")))) &&
    (await check(current, "public.create")) &&
    !abortSignal.aborted;
  if (!origin || !session.id || !session.turn.id || !(await eligible())) return unavailable;
  const files = await Result.tryPromise(() => create(db));
  if (Result.isError(files) || !files.value.length || !(await eligible())) return unavailable;
  const identity = { ...origin, session: session.id, turn: session.turn.id, workspace } as const;
  const saved = await Result.tryPromise(() => stageFiles(db, identity, ctx.callId, files.value));
  if (Result.isError(saved) || Result.isError(saved.value)) return unavailable;
  return saved.value.value;
}

/** A revision replaces only the same named artifact. Never pick up files from a previous turn. */
export function stagedFiles(records: readonly CallObservation[]) {
  const selected = new Map<string, z.output<typeof staged>["files"][number]>();
  for (const call of records) {
    if (
      (call.name !== "publish_artifact" &&
        call.name !== "render_chart" &&
        call.name !== "commit_overflow_pfp") ||
      call.state !== "completed" ||
      call.outcome !== "completed" ||
      call.error ||
      call.hidden
    )
      continue;
    const completed = staged.safeParse(call.output).data;
    if (completed) for (const item of completed.files) selected.set(item.name, item);
  }
  return [...selected.values()];
}

/** Limit the final message to a single valid batch bound to its session and turn. */
export function selectFiles(records: readonly CallObservation[], session: string, turn: string) {
  const files = stagedFiles(records);
  if (!files.length) return Result.ok(undefined);
  return Result.try(() => artifacts.parse({ session, turn, files }));
}

/** Inspect the same turn as the final answer, including after recovery from a daemon restart. */
export function artifactReceipts(view: SessionView, session: string, turnId: string) {
  return selectFiles(calls(view, { turnId, kind: "tool" }), session, turnId);
}
