/** @fileoverview Follow actual runtime imports, including indirect imports through shared code. */

import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { join, relative } from "node:path";

import { z } from "zod";
const root = join(import.meta.dir, "../../..");
const lock = z
  .object({
    workspaces: z.record(
      z.string(),
      z.object({ dependencies: z.record(z.string(), z.string()).optional() }),
    ),
  })
  .safeParse(Bun.JSONC.parse(await Bun.file(join(root, "bun.lock")).text()));
assert.ok(lock.success);
const dependencies = [
  ...new Set(Object.values(lock.data.workspaces).flatMap((w) => Object.keys(w.dependencies ?? {}))),
].filter((name) => !name.startsWith("@wack/"));

async function inputs(entrypoints: string[]) {
  const build = await Bun.build({
    root,
    target: "bun",
    entrypoints: entrypoints.map((name) => join(root, name)),
    external: dependencies,
    metafile: true,
  });
  expect(build.success).toBe(true);
  assert.ok(build.metafile);
  // Bun reports paths relative to the directory that launched the tests.
  return Object.keys(build.metafile.inputs).map((path) => relative(root, path));
}

test("the bot uses only Buffer’s MCP and database helpers from the agent", async () => {
  const modules = await inputs(["apps/bot/index.ts", "apps/bot/register-commands.ts"]);
  expect(modules).toContain("apps/bot/events/auto-thread.ts");
  expect(modules).toContain("apps/bot/events/post-reactions.ts");
  expect(modules).toContain("apps/bot/framework/dispatch.ts");
  expect(modules.filter((name) => name.startsWith("apps/agent/")).toSorted()).toEqual([
    "apps/agent/lib/db/index.ts",
    "apps/agent/lib/db/schemas/agent-artifacts.ts",
    "apps/agent/lib/mcp.ts",
  ]);
});

test("bot code never runs in the conversation daemon or an Eve entrypoint", async () => {
  const sources = new Bun.Glob("apps/agent/agent/**/*.ts");
  const modules = await inputs(["apps/agent/gateway/index.ts", ...sources.scanSync({ cwd: root })]);
  expect(modules).toContain("apps/agent/gateway/index.ts");
  expect(modules).toContain("apps/agent/agent/agent.ts");
  expect(modules.filter((name) => name.startsWith("apps/bot/"))).toEqual([]);
});
