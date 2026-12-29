/** @fileoverview Only disposable machines accept shell source. Shared imports cannot replace code. */
import { isUtf8 } from "node:buffer";

import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "./failure.ts";
import { hash, workspaceScope } from "./operation.ts";
import { type WorkspaceStore } from "./store.ts";

const project = z.enum(["hack-night", "commit-overflow", "community"]);
const filename = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.txt$/u);
const script = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.sh$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const importPath = z
  .string()
  .max(512)
  .regex(/^\/workspace\/(?:[\w-]+\/)*[\w-]+\.(?:txt|md|csv)$/u);
const scratch = z.strictObject({ kind: z.literal("run"), command: z.string().min(1).max(32_768) });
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
const trusted = z.strictObject({ kind: z.literal("script"), project, script });
export const scratchRequest = z.strictObject({ task: scratch });
export const nativeRequest = z.strictObject({
  task: z.union([...reads, transfer, trusted]),
});

/** Discovery lists only the operations and pinned scripts the current caller can use. */
export function organizerRequest(imports: boolean, scripts: string[]) {
  const commands = scripts.length ? [trusted.extend({ script: z.enum(scripts) })] : [];
  return z.strictObject({ task: z.union([...reads, ...(imports ? [transfer] : []), ...commands]) });
}
export type NativeTask = z.output<typeof nativeRequest>["task"];
export interface NativeProgram {
  cwd?: string;
  args: string[];
}

/** Only the deployment operator can pin scripts. */
export function approvedScripts() {
  const data = Result.try((): unknown => JSON.parse(process.env.WACK_NATIVE_SCRIPTS ?? "{}"));
  return z.record(script, digest).safeParse(Result.isOk(data) ? data.value : {}).data ?? {};
}

function rejected() {
  return Result.err(
    new InvalidInput({
      subject: "native program",
      issues: ["Invalid command, source file or script."],
    }),
  );
}

async function artifact(
  store: WorkspaceStore,
  session: string,
  task: Extract<NativeTask, { kind: "import" }>,
) {
  const scope = workspaceScope(session);
  const ref = await store.reference(scope);
  if (Result.isError(ref)) return rejected();
  const record = await store.read(scope, ref.value.generation);
  if (Result.isError(record)) return rejected();
  const file = record.value.snapshot.entries.find((item) => item.path === task.source);
  if (file?.kind !== "file" || file.mode & 0o111) return rejected();
  const bytes = Buffer.from(file.data, "base64");
  if (
    !bytes.length ||
    bytes.length > 16_384 ||
    !isUtf8(bytes) ||
    bytes.includes(0) ||
    hash(bytes) !== task.sha256
  )
    return rejected();
  return Result.ok(bytes.toString("base64"));
}

const createFile = `set -eu
umask 077
tmp=$(mktemp .import.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
printf %s "$2" | base64 -d > "$tmp"
printf '%s  %s\\n' "$3" "$tmp" | sha256sum -c --status
ln -T -- "$tmp" "$1"
printf '%s  %s\\n' "$3" "$1"`;

const runScript = `set -eu
file="/wack/scripts/$1"
test -f "$file" && test ! -L "$file" || exit 1
printf '%s  %s\\n' "$2" "$file" | sha256sum -c --status
exec /bin/bash --noprofile --norc "$file"`;

/** Pass file data and names as positional arguments to fixed programs, never as shell source. */
export async function nativeProgram(
  task: NativeTask,
  session: string,
  store: WorkspaceStore,
  approved?: string,
) {
  const program = (cwd: string | undefined, code: string, ...args: string[]) =>
    Result.ok({
      ...(cwd && { cwd }),
      args: ["--noprofile", "--norc", "-c", code, "wack", ...args],
    });
  if (task.kind === "run") {
    if (task.command.includes("\0") || Buffer.byteLength(task.command) > 32_768) return rejected();
    return program(undefined, task.command);
  }
  const cwd = "/wack/projects/" + task.project;
  switch (task.kind) {
    case "list":
      return program(cwd, 'find . -maxdepth 1 -type f -name "*.txt" -print | head -n 100');
    case "read":
      return program(cwd, 'test -f "$1" && test ! -L "$1" && head -c 16384 -- "$1"', task.filename);
    case "script":
      return approved ? program(cwd, runScript, task.script, approved) : rejected();
    case "import": {
      const data = await artifact(store, session, task);
      if (Result.isError(data)) return data;
      return program(cwd, createFile, task.filename, data.value, task.sha256);
    }
  }
}
