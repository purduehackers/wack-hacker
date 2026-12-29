/** @fileoverview Run the Discord channel in a disposable Eve project with no provider credentials. */
import assert from "node:assert/strict";
import { cp, mkdtempDisposable, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

const result = await Result.tryPromise(async () => {
  const root = join(import.meta.dir, "..");
  await using scratch = await mkdtempDisposable(join(tmpdir(), "wack-discord-"));
  const cwd = scratch.path;
  for (const item of ["agent", "shared", "package.json"]) {
    await cp(join(root, item), join(cwd, item), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(cwd, "node_modules"), "dir");
  await cp(join(import.meta.dir, "agent.ts"), join(cwd, "agent/agent.ts"));
  await cp(join(import.meta.dir, "tools/probe.ts"), join(cwd, "agent/tools/probe.ts"));
  for (const file of ["discord.eval.ts", "evals.config.ts"]) {
    await cp(join(import.meta.dir, file), join(cwd, "evals", file));
  }

  const selector = join(cwd, "agent/sandbox.ts");
  const source = await Bun.file(selector).text();
  const opened = join(cwd, "workspace-opened");
  // Observe prewarming too. A background startup failure can leave the reply intact.
  const watched = source.replace(
    "() => environment.open()",
    "async () => { await writeFile(" +
      JSON.stringify(opened) +
      ',"opened"); return environment.open(); }',
  );
  assert.notEqual(watched, source);
  await Bun.write(selector, 'import {writeFile} from "node:fs/promises";\n' + watched);
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "eve", "eval"], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      EVE_TELEMETRY_DISABLED: "1",
      AGENT_INGRESS_SECRET: crypto.randomUUID(),
    },
    stdout: "inherit",
    stderr: "inherit",
    timeout: 60_000,
  });
  assert.equal(await child.exited, 0);

  assert.equal(await Bun.file(opened).exists(), false, "Unexpected workspace access");
});
if (Result.isError(result)) {
  console.error(result.error.cause);
  process.exitCode = 1;
}
