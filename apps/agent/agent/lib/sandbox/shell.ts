/** @fileoverview Only virtual files cross command boundaries. The caller controls snapshot commits. */

import { Result } from "better-result";
import { Bash, defineCommand } from "just-bash";

import { InvalidInput } from "./failure.ts";
import { isPersistentPath, limits, type WorkspaceFs } from "./snapshot.ts";

interface ShellOptions {
  readonly command: string;
  readonly workingDirectory: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

const baseEnv = { HOME: "/home/wack", PATH: "/usr/bin:/bin", AI_AGENT: "eve", TMPDIR: "/tmp" };

// Eve's grep resolves both search roots with GNU realpath and a NUL terminator.
const realpath = defineCommand("realpath", async (args, ctx) => {
  const [exists, zero, end, path] = args;
  if (args.length !== 4 || exists !== "-e" || zero !== "-z" || end !== "--" || !path)
    return { exitCode: 2, stdout: "", stderr: "usage: realpath -e -z -- path\n" };
  const resolved = await Result.tryPromise(async () => {
    const canonical = await ctx.fs.realpath(ctx.fs.resolvePath(ctx.cwd, path));
    return isPersistentPath(canonical) && (await ctx.fs.exists(canonical)) ? canonical : "";
  });
  if (Result.isError(resolved) || !resolved.value)
    return { exitCode: 1, stdout: "", stderr: "realpath: path unavailable\n" };
  return { exitCode: 0, stdout: resolved.value + "\0", stderr: "" };
});

function invalid(issue: string) {
  return new InvalidInput({ subject: "workspace command", issues: [issue] });
}

/** Use a fresh interpreter with only explicit variables and a private, bounded filesystem. */
export async function runShell(
  fs: WorkspaceFs,
  options: ShellOptions,
): Promise<Result<{ exitCode: number; stdout: string; stderr: string }, InvalidInput>> {
  const { command, workingDirectory, env } = options;
  if (options.signal?.aborted) return Result.err(invalid("cancelled"));
  if (Buffer.byteLength(command) > limits.sourceBytes)
    return Result.err(invalid("command source limit exceeded"));
  if (Buffer.byteLength(JSON.stringify(env ?? {})) > limits.sourceBytes)
    return Result.err(invalid("command environment limit exceeded"));
  if (!isPersistentPath(workingDirectory)) return Result.err(invalid("invalid working directory"));

  // The interpreter creates a missing cwd during startup, even for read-only commands.
  const directory = await Result.tryPromise({
    try: () => fs.stat(workingDirectory),
    catch: () => invalid("working directory unavailable"),
  });
  if (Result.isError(directory)) return directory;
  if (!directory.value.isDirectory) return Result.err(invalid("working directory is a file"));

  const deadline = AbortSignal.timeout(limits.commandMs);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const output = await Result.tryPromise({
    try: () => {
      // This interpreter shares Eve's process. Private addresses belong to the host, outside the sandbox.
      const shell = new Bash({
        network: { dangerouslyAllowFullInternetAccess: true, denyPrivateRanges: true },
        fs,
        cwd: workingDirectory,
        env: { ...baseEnv, ...env },
        customCommands: [realpath],
        python: true,
        javascript: true,
        executionLimitProfile: "hardened",
        executionLimits: {
          maxSourceBytes: limits.sourceBytes,
          maxOutputSize: limits.outputBytes,
          maxExecutionTimeMs: limits.commandMs,
          maxPythonTimeoutMs: limits.commandMs,
          maxJsTimeoutMs: limits.commandMs,
          maxCommandCount: 5_000,
          maxLoopIterations: 5_000,
          maxFileSystemBytes: limits.bytes,
          maxWorkerMessageBytes: 8 * 1024 * 1024,
          maxLiveBytes: 32 * 1024 * 1024,
          maxInputBytes: 8 * 1024 * 1024,
          maxArchiveBytes: limits.bytes,
          maxArchiveEntryBytes: limits.fileBytes,
          maxArchiveEntries: limits.entries,
          maxStringLength: limits.fileBytes,
        },
      });
      return shell.exec(command, { signal, rawScript: true });
    },
    catch: () => invalid("interpreter failed"),
  });
  // A cancellation must discard private writes even if the interpreter returns an exit code.
  if (signal.aborted) return Result.err(invalid(deadline.aborted ? "timed out" : "cancelled"));
  if (Result.isError(output)) return output;
  const { exitCode, stdout, stderr } = output.value;
  if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > limits.outputBytes)
    return Result.err(invalid("command output limit exceeded"));
  return Result.ok({ exitCode, stdout, stderr });
}
