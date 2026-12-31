/** @fileoverview Exercise the same virtual interpreter the deployment uses, without provider credentials. */

import { expect, test } from "bun:test";

import { Result } from "better-result";

import { runShell } from "../../agent/lib/sandbox/shell.ts";
import { limits, WorkspaceFs } from "../../agent/lib/sandbox/snapshot.ts";

const workingDirectory = "/workspace";

test("commands keep files while discarding shell state and per-call variables", async () => {
  const fs = new WorkspaceFs();
  const first = await runShell(fs, {
    workingDirectory,
    env: { INPUT: "hello" },
    command: 'mkdir sub && cd sub && export LOCAL=one && printf "%s" "$INPUT" > note && exit 3',
  });
  expect(first).toEqual(Result.ok({ exitCode: 3, stdout: "", stderr: "" }));
  const second = await runShell(fs, {
    workingDirectory,
    command: 'printf "%s:%s:%s:%s:" "$PWD" "$HOME" "$INPUT" "$LOCAL"; cat sub/note',
  });
  expect(second).toEqual(
    Result.ok({ exitCode: 0, stdout: "/workspace:/home/wack:::hello", stderr: "" }),
  );
  expect(await new WorkspaceFs().exists("/workspace/sub/note")).toBe(false);
});

test("the virtual shell has curl without host files or native processes", async () => {
  const fs = new WorkspaceFs();
  const curl = await runShell(fs, { command: "command -v curl", workingDirectory });
  expect(curl).toMatchObject({ value: { exitCode: 0, stdout: "/usr/bin/curl\n" } });
  for (const command of ["cat /etc/passwd", "command -v bun", "node --version"]) {
    const result = await runShell(fs, { command, workingDirectory });
    expect(result).toMatchObject({ value: { stdout: "" } });
    if (Result.isOk(result)) expect(result.value.exitCode).not.toBe(0);
  }
});

test("CPython, jq and QuickJS share virtual files without host credentials", async () => {
  const fs = new WorkspaceFs();
  const key = "WACK_TEST_WORKSPACE_" + crypto.randomUUID().replaceAll("-", "");
  process.env[key] = "host-only";
  try {
    const python = await runShell(fs, {
      workingDirectory,
      command: `python3 -c 'import json, os; json.dump([7, os.environ.get("${key}", "absent")], open("rows.json","w"))'`,
    });
    expect(python).toEqual(Result.ok({ exitCode: 0, stdout: "", stderr: "" }));
    expect(await runShell(fs, { workingDirectory, command: "jq -r '.[]' rows.json" })).toEqual(
      Result.ok({ exitCode: 0, stdout: "7\nabsent\n", stderr: "" }),
    );
    const js = await runShell(fs, {
      workingDirectory,
      command: `js-exec -c 'console.log(process.env["${key}"] ?? "absent", String(BigInt(21)*2n))'`,
    });
    expect(js).toEqual(Result.ok({ exitCode: 0, stdout: "absent 42\n", stderr: "" }));
    expect(await runShell(fs, { command: `printf "%s" "$${key}"`, workingDirectory })).toEqual(
      Result.ok({ exitCode: 0, stdout: "", stderr: "" }),
    );
  } finally {
    delete process.env[key];
  }
}, 30_000);

test("invalid directories, oversized UTF-8 inputs and cancelled work fail before execution", async () => {
  const fs = new WorkspaceFs();
  const tooLarge = "🍎".repeat(limits.sourceBytes / 4 + 1);
  const write = { command: "touch marker", workingDirectory };
  for (const options of [
    { ...write, workingDirectory: "/etc" },
    { ...write, workingDirectory: "/workspace/../etc" },
    { ...write, workingDirectory: "/workspace/missing" },
    { ...write, command: write.command + " #" + tooLarge },
    { ...write, env: { INPUT: tooLarge } },
    { ...write, signal: AbortSignal.abort() },
  ]) {
    expect(await runShell(fs, options)).toMatchObject({ error: { _tag: "InvalidInput" } });
  }
  expect(await fs.exists("/workspace/marker")).toBe(false);
  expect(await fs.exists("/workspace/missing")).toBe(false);
});

test("a running command honors cancellation and cannot run later statements", async () => {
  const fs = new WorkspaceFs();
  const result = await runShell(fs, {
    workingDirectory,
    command: "sleep 2; touch marker",
    signal: AbortSignal.timeout(50),
  });
  expect(result).toMatchObject({ error: { issues: ["cancelled"] } });
  expect(await fs.exists("/workspace/marker")).toBe(false);
});

test("commands enforce the combined output budget", async () => {
  const fs = new WorkspaceFs();
  await fs.writeFile("/workspace/large", "x".repeat(limits.outputBytes + 1));
  const result = await runShell(fs, { workingDirectory, command: "cat large" });
  expect(result).toMatchObject({ value: { stdout: "", stderr: expect.stringContaining("limit") } });
});
