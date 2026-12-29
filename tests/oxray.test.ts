/** @fileoverview A disposable Git index keeps the suppression fixtures away from the working tree. */
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import { checkOxray } from "../scripts/check-oxray.ts";

const policy = await Bun.file(join(import.meta.dir, "../.oxlintrc.json")).text();
const manifest = await Bun.file(join(import.meta.dir, "../package.json")).text();

async function fixture() {
  const directory = await Result.tryPromise(() => mkdtempDisposable(join(tmpdir(), "wack-lint-")));
  assert.ok(Result.isOk(directory));
  const root = directory.value.path;
  await Bun.$`git init --quiet`.cwd(root);
  await Bun.write(join(root, ".oxlintrc.json"), policy);
  await Bun.write(join(root, "package.json"), manifest);
  await Bun.write(join(root, "tracked.ts"), 'const text = "// @ts-ignore";');
  await Bun.$`git add tracked.ts`.cwd(root);
  return directory.value;
}

test("each installed rule and the type-aware lint settings must remain active", async () => {
  await using repo = await fixture();
  const baseline = await checkOxray(repo.path);
  expect(baseline.oxray).toBeGreaterThan(0);
  expect(baseline.oxclippy).toBeGreaterThan(0);
  for (const [from, to, failure] of [
    ['"rayhanadev/no-throw": "error"', '"rayhanadev/no-throw": "warn"', "rayhanadev/no-throw"],
    ['"oxclippy/manual-find": "warn",', "", "oxclippy/manual-find"],
    ['"oxclippy/manual-find": "warn"', '"oxclippy/manual-find": "off"', "oxclippy/manual-find"],
    ['"@rayhanadev/ox"', '"wrong"', "Missing @rayhanadev/ox"],
    ['"oxclippy"', '"wrong"', "Missing oxclippy"],
    ['"typeAware": true', '"typeAware": false', "typeAware"],
    ['"typeCheck": true', '"typeCheck": false', "typeCheck"],
    [
      '"reportUnusedDisableDirectives": "error"',
      '"reportUnusedDisableDirectives": "off"',
      "reportUnusedDisableDirectives",
    ],
    ['"rules": {', '"ignorePatterns": ["**/*.ts"], "rules": {', "ignorePatterns"],
    ['"rules": {', '"overrides": [{}], "rules": {', "overrides"],
  ] as const) {
    await Bun.write(join(repo.path, ".oxlintrc.json"), policy.replace(from, to));
    await expect(checkOxray(repo.path)).rejects.toThrow(failure);
  }
});

test("a nested configuration cannot silently exempt a subtree", async () => {
  await using repo = await fixture();
  await Bun.write(join(repo.path, "nested/.oxlintrc.json"), "{}");
  await expect(checkOxray(repo.path)).rejects.toThrow("nested/.oxlintrc.json");
});

test("a shell no-op or ignored exit status cannot satisfy the lint gate", async () => {
  await using repo = await fixture();
  for (const script of ["oxlint", "echo --deny-warnings", "oxlint --deny-warnings || true"]) {
    await Bun.write(
      join(repo.path, "package.json"),
      manifest.replace("oxlint --deny-warnings", script),
    );
    await expect(checkOxray(repo.path)).rejects.toThrow("--deny-warnings");
  }
});

test("parse comments in tracked and untracked sources without flagging quoted examples", async () => {
  await using repo = await fixture();
  const untracked = join(repo.path, "new source.mts");
  await Bun.write(untracked, "const example = `\n/* oxlint-disable */\n`;");
  expect((await checkOxray(repo.path)).files).toBe(2);
  for (const comment of [
    "// @ts-nocheck",
    "/* @ts-expect-error */",
    "// oxlint-disable-next-line rayhanadev/no-throw",
    "/* eslint-disable */",
    '/* eslint no-alert: "off" */',
  ]) {
    await Bun.write(untracked, "\n" + comment);
    await expect(checkOxray(repo.path)).rejects.toThrow("new source.mts:2");
  }
  await Bun.write(untracked, "");
  await Bun.write(join(repo.path, "tracked.ts"), "// @ts-ignore");
  await expect(checkOxray(repo.path)).rejects.toThrow("tracked.ts:1");
});
