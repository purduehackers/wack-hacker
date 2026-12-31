/** @fileoverview Disposable commands and explicitly selected organizer projects. */

import { Result } from "better-result";
import { z } from "zod";

import { maxBytes } from "../../../lib/artifacts.ts";
import { InvalidInput } from "./failure.ts";
import { hash, workspaceScope } from "./operation.ts";
import { type WorkspaceStore } from "./store.ts";

const project = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/u);
const filename = z.string().regex(/^[\w][\w. -]{0,179}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const importPath = z
  .string()
  .max(1024)
  .regex(/^\/workspace\/(?:[\w][\w. -]*\/)*[\w][\w. -]*$/u);
const scratch = z.strictObject({
  kind: z.literal("run"),
  command: z.string().min(1).max(32_768),
  attachment: z
    .string()
    .regex(/^\/workspace\/\.eve\/attachments\/[a-f0-9]{16}\/[\w.-]+$/u)
    .optional(),
});
const reads = [
  scratch,
  z.strictObject({ kind: z.literal("list"), project }),
  z.strictObject({ kind: z.literal("read"), project, filename }),
] as const;
const transfer = z.strictObject({
  kind: z.literal("import"),
  project,
  filename,
  source: importPath,
  sha256: digest,
});
const work = scratch.omit({ attachment: true }).extend({ kind: z.literal("work"), project });
export const scratchRequest = z.strictObject({ task: scratch });
export const nativeRequest = z.strictObject({ task: z.union([...reads, work, transfer]) });

/** Only show project commands the authenticated organizer can run. */
export function organizerRequest(draft: boolean, imports: boolean) {
  if (!draft) return z.strictObject({ task: z.union(reads) });
  return imports ? nativeRequest : z.strictObject({ task: z.union([...reads, work]) });
}
// Internal read for publish_artifact. A model never receives the file bytes.
export const nativeExport = z.strictObject({
  kind: z.literal("export"),
  project,
  path: z
    .string()
    .max(512)
    .regex(/^(?:[\w-]+\/)*[\w-]+\.\w+$/u),
  sha256: digest,
});
export type NativeTask = z.output<typeof nativeRequest>["task"] | z.output<typeof nativeExport>;
export interface NativeProgram {
  cwd?: string;
  args: string[];
  input?: { path: string; content: Buffer };
  output?: string;
}

function rejected() {
  return Result.err(
    new InvalidInput({
      subject: "native program",
      issues: ["Invalid command or source file."],
    }),
  );
}

async function artifact(
  store: WorkspaceStore,
  session: string,
  task: { source: string; sha256?: string },
) {
  const scope = workspaceScope(session);
  const ref = await store.reference(scope);
  if (Result.isError(ref)) return rejected();
  const record = await store.read(scope, ref.value.generation);
  if (Result.isError(record)) return rejected();
  const file = record.value.snapshot.entries.find((item) => item.path === task.source);
  if (file?.kind !== "file") return rejected();
  const bytes = Buffer.from(file.data, "base64");
  if (task.sha256 && hash(bytes) !== task.sha256) return rejected();
  return Result.ok(bytes);
}

const createFile = `set -eu
trap 'rm -f -- "$2"' EXIT
printf '%s  %s\\n' "$3" "$2" | sha256sum -c --status
chmod 600 "$2"
ln -T -- "$2" "$1"
printf '%s  %s\\n' "$3" "$1"`;

/** Stage verified session files as data, including binary artifacts and source code. */
export async function nativeProgram(task: NativeTask, session: string, store: WorkspaceStore) {
  const cwd = task.kind === "run" ? undefined : "/wack/projects/" + task.project;
  const program = (code: string, ...args: string[]): NativeProgram => ({
    ...(cwd && { cwd }),
    args: ["--noprofile", "--norc", "-c", code, "wack", ...args],
  });
  switch (task.kind) {
    case "run":
    case "work":
      if (task.command.includes("\0") || Buffer.byteLength(task.command) > 32_768)
        return rejected();
      if (task.kind === "run" && task.attachment) {
        const file = await artifact(store, session, { source: task.attachment });
        if (file.isErr()) return file;
        return Result.ok({
          ...program(task.command),
          input: { path: "/tmp/attachment", content: file.value },
        });
      }
      return Result.ok(program(task.command));
    case "list":
      return Result.ok(program("ls -A | head -n 100"));
    case "read":
      return Result.ok(
        program('test -f "$1" && test ! -L "$1" && head -c 16384 -- "$1"', task.filename),
      );
    case "export": {
      const path = cwd + "/" + task.path;
      const inspect =
        'test "$(realpath -e -- "$1")" = "$1" && test -f "$1" && test ! -x "$1" && test "$(stat -c %s -- "$1")" -le "$2"';
      return Result.ok({ ...program(inspect, path, String(maxBytes)), output: path });
    }
    case "import": {
      const data = await artifact(store, session, task);
      if (Result.isError(data)) return data;
      const path = "/wack/scratch/" + crypto.randomUUID();
      return Result.ok({
        ...program(createFile, task.filename, path, task.sha256),
        input: { path, content: data.value },
      });
    }
  }
}
