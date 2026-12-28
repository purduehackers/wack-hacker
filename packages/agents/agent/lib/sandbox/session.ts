/** @fileoverview Eve stages files through a byte connection. Only checkpointed tools can commit user edits. */
import { posix } from "node:path";

import { InvalidInput } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import type { SandboxProcess } from "eve/sandbox";
import type { SandboxConnection } from "eve/sandbox/provider";

import { toSandbox } from "./boundary.ts";
import { hash, type WorkspaceReference } from "./operation.ts";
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

interface SessionData {
  readonly reference: WorkspaceReference;
  readonly store: WorkspaceStore;
}

const skillsRoot = "/home/wack/.agents/skills";
const installedSkill = /^\/home\/wack\/\.agents\/skills\/[\w.-]+\/[^\0]+$/u;
const attachment = /^\/workspace\/\.eve\/attachments\/([a-f0-9]{16})\/[\w.-]+$/u;

/** Commands cannot replace staged evidence or Eve's trusted skill instructions. */
export function protectedPath(path: string): boolean {
  return (
    path === "/workspace/.eve" ||
    path.startsWith("/workspace/.eve/") ||
    path === "/home/wack/.agents" ||
    path.startsWith("/home/wack/.agents/")
  );
}

function denied(issue: string) {
  return new InvalidInput({ subject: "virtual workspace", issues: [issue] });
}

function validPath(path: string) {
  return isPersistentPath(path) && Buffer.byteLength(path) <= limits.pathBytes;
}

async function writeFiles(
  fs: WorkspaceFs,
  files: Parameters<SandboxConnection["writeFiles"]>[0]["files"],
  preparing: boolean,
) {
  for (const { content, path } of files) {
    if (!validPath(path) || content.byteLength > limits.fileBytes)
      return Result.err(denied("Invalid path or oversized file."));
    if (!preparing) {
      const prefix = attachment.exec(path)?.[1];
      if (prefix !== undefined && prefix === hash(content).slice(0, 16)) {
        if (await fs.exists(path)) {
          if (!Buffer.from(await fs.readFileBuffer(path)).equals(content))
            return Result.err(denied("An existing attachment cannot change."));
          continue;
        }
      } else if (!installedSkill.test(path)) {
        return Result.err(denied("Use the checkpointed write_file tool to edit user files."));
      }
    }
    await fs.mkdir(posix.dirname(path), { recursive: true });
    if ((await fs.realpath(posix.dirname(path))) !== posix.dirname(path))
      return Result.err(denied("Cannot stage a file through a link."));
    await fs.writeFile(path, content);
  }
  return Result.ok(undefined);
}

function bufferedProcess(
  output: Promise<
    Result<{ exitCode: number; stdout: string; stderr: string }, InvalidInput | WorkspaceFailure>
  >,
  controller: AbortController,
): SandboxProcess {
  const stream = (key: "stdout" | "stderr") =>
    new ReadableStream<Uint8Array>({
      async start(sink) {
        const result = await output;
        if (Result.isError(result)) return sink.error(result.error);
        if (result.value[key]) sink.enqueue(new TextEncoder().encode(result.value[key]));
        sink.close();
      },
    });
  return {
    stdout: stream("stdout"),
    stderr: stream("stderr"),
    async wait() {
      const result = await toSandbox(await output);
      return { exitCode: result.exitCode };
    },
    async kill() {
      controller.abort();
      await output;
    },
  };
}

/** A build connection holds only the seed snapshot. Runtime calls re-read their fenced generation. */
export function createConnection(seed: Snapshot, session?: SessionData) {
  let snapshot = seed;
  const lifetime = new AbortController();
  let idle = Promise.resolve();

  function access<T>(
    mode: "read" | "command" | "stage",
    cancel: AbortSignal | undefined,
    action: (fs: WorkspaceFs, signal: AbortSignal) => Promise<Result<T, InvalidInput>>,
  ) {
    const signal = cancel ? AbortSignal.any([lifetime.signal, cancel]) : lifetime.signal;
    const operation = idle.then(async (): Promise<Result<T, InvalidInput | WorkspaceFailure>> => {
      if (signal.aborted) return Result.err(denied("Workspace access cancelled."));
      const current =
        session &&
        (await session.store.read(session.reference.scope, session.reference.generation));
      if (current && Result.isError(current)) return Result.err(current.error);
      const before = current?.value.snapshot ?? snapshot;
      const fs = await restore(before);
      if (Result.isError(fs)) return Result.err(fs.error);
      const execution = await Result.tryPromise({
        try: () => action(fs.value, signal),
        catch: () => denied("The virtual filesystem refused the operation."),
      });
      if (Result.isError(execution)) return Result.err(execution.error);
      const result = execution.value;
      if (Result.isError(result)) return result;
      if (signal.aborted) return Result.err(denied("Workspace access cancelled."));
      if (mode === "read") return result;
      const after = await capture(fs.value);
      if (Result.isError(after)) return Result.err(after.error);
      if (signal.aborted) return Result.err(denied("Workspace access cancelled."));
      if (JSON.stringify(after.value) === JSON.stringify(before)) return result;
      if (session && current) {
        if (mode === "command")
          return Result.err(denied("Use the checkpointed bash tool to change files."));
        const stored = await session.store.commit(current.value, after.value);
        if (Result.isError(stored)) return Result.err(stored.error);
      } else {
        snapshot = after.value;
      }
      return result;
    });
    idle = operation.then(() => undefined);
    return operation;
  }

  async function close() {
    lifetime.abort();
    await idle;
  }

  const connection: SandboxConnection = {
    async spawn(options) {
      if (options.stdin)
        return toSandbox(Result.err(denied("Interactive input is unavailable in this workspace.")));
      const controller = new AbortController();
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const output = access("command", signal, (fs, abort) =>
        runShell(fs, { ...options, signal: abort }),
      );
      return bufferedProcess(output, controller);
    },
    async readFile({ path, signal }) {
      return toSandbox(
        await access("read", signal, async (fs) => {
          if (!validPath(path)) return Result.err(denied("Invalid virtual path."));
          return Result.ok((await fs.exists(path)) ? await fs.readFileBuffer(path) : wireNull);
        }),
      );
    },
    async writeFiles({ files, signal }) {
      return toSandbox(await access("stage", signal, (fs) => writeFiles(fs, files, !session)));
    },
    async removePath({ path, signal, force, recursive }) {
      return toSandbox(
        await access("stage", signal, async (fs) => {
          if (
            !validPath(path) ||
            (session &&
              !(posix.dirname(path) === skillsRoot && /^[\w.-]+$/u.test(posix.basename(path))))
          ) {
            return Result.err(denied("Use the checkpointed bash tool to remove user files."));
          }
          await fs.rm(path, { force: force ?? false, recursive: recursive ?? false });
          return Result.ok(undefined);
        }),
      );
    },
    stop: close,
    close,
  };
  return { connection, snapshot: () => snapshot };
}
