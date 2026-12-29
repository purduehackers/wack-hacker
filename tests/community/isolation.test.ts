/** @fileoverview Follow actual runtime imports, including indirect imports through shared code. */
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");

async function inputs(entrypoints: string[]) {
  const build = await Bun.build({
    root,
    target: "bun",
    entrypoints,
    packages: "external",
    metafile: true,
  });
  expect(build.success).toBe(true);
  assert.ok(build.metafile);
  return Object.keys(build.metafile.inputs);
}

test("community runs without the agent, its service binding or the conversation daemon", async () => {
  const modules = await inputs(["community/index.ts", "community/register-commands.ts"]);
  expect(modules).toContain("community/events/auto-thread.ts");
  expect(modules).toContain("community/events/post-reactions.ts");
  expect(modules).toContain("community/framework/dispatch.ts");
  expect(modules.filter((name) => !name.startsWith("community/")).sort()).toEqual([
    "shared/core/commit-overflow-card.ts",
    "shared/core/commit-overflow.ts",
    "shared/core/discord/constants.ts",
    "shared/core/discord/index.ts",
    "shared/core/discord/roles.ts",
    "shared/core/env/badges.ts",
    "shared/core/errors.ts",
    "shared/core/failure-info.ts",
    "shared/core/failures.ts",
    "shared/core/formats.ts",
    "shared/core/json.ts",
    "shared/core/phack-links.ts",
    "shared/core/phack-store.ts",
    "shared/core/phack.ts",
    "shared/core/privacy.ts",
    "shared/core/redis/client.ts",
    "shared/core/result/index.ts",
    "shared/core/text.ts",
    "shared/discord-access.ts",
    "shared/discord-ids.ts",
    "shared/discord-members.ts",
    "shared/event-feed.ts",
    "shared/nonce.ts",
    "shared/wire-values.json",
  ]);
});

test("community code never runs in the conversation daemon or an Eve entrypoint", async () => {
  const sources = new Bun.Glob("agent/**/*.ts");
  const modules = await inputs(["gateway/index.ts", ...sources.scanSync({ cwd: root })]);
  expect(modules).toContain("gateway/index.ts");
  expect(modules).toContain("agent/agent.ts");
  expect(modules.filter((name) => name.startsWith("community/"))).toEqual([]);
});
