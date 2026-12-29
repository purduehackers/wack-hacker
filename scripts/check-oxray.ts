/** @fileoverview A clean lint run cannot detect a rule that the configuration left out. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { Result } from "better-result";
import { parseSync } from "oxc-parser";
import { z } from "zod";

const manifest = z.object({ scripts: z.object({ lint: z.literal("oxlint --deny-warnings") }) });
const oxray = z.object({ name: z.literal("rayhanadev"), specifier: z.literal("@rayhanadev/ox") });
const config = z.object({
  jsPlugins: z.array(z.union([z.string(), z.object({ name: z.string(), specifier: z.string() })])),
  plugins: z.array(z.string()),
  categories: z.object({ correctness: z.literal("error") }),
  options: z.object({
    typeAware: z.literal(true),
    typeCheck: z.literal(true),
    reportUnusedDisableDirectives: z.literal("error"),
  }),
  rules: z
    .object({
      "typescript/no-explicit-any": z.literal("error"),
      "typescript/no-non-null-assertion": z.literal("error"),
      "typescript/no-unnecessary-type-assertion": z.literal("error"),
      "typescript/consistent-type-assertions": z.tuple([
        z.literal("error"),
        z.object({ assertionStyle: z.literal("never") }),
      ]),
      "unicorn/no-null": z.literal("error"),
    })
    .catchall(z.literal(["error", "warn"])),
  overrides: z.never().optional(),
  ignorePatterns: z.never().optional(),
  extends: z.never().optional(),
});

/** Neither plugin ships type declarations. Read the installed exports on every run. */
async function installed(specifier: string) {
  const rules = z.record(
    z.string(),
    z.union([z.object({ create: z.function() }), z.object({ createOnce: z.function() })]),
  );
  const plugin = z.object({ default: z.object({ rules }) });
  const loaded = await Result.tryPromise(() => import(specifier));
  assert.ok(Result.isOk(loaded), "Cannot load " + specifier);
  const parsed = plugin.safeParse(loaded.value);
  assert.ok(parsed.success, "Missing rule exports from " + specifier);
  const names = Object.keys(parsed.data.default.rules);
  assert.ok(names.length > 0, "No rules exported by " + specifier);
  return names;
}

async function configuration(root: string) {
  const pkg = manifest.safeParse(
    Bun.JSONC.parse(await Bun.file(join(root, "package.json")).text()),
  );
  assert.ok(pkg.success, "Keep the lint script set to oxlint --deny-warnings");
  const parsed = config.safeParse(
    Bun.JSONC.parse(await Bun.file(join(root, ".oxlintrc.json")).text()),
  );
  assert.ok(parsed.success, parsed.error?.message);
  const { rules, plugins, jsPlugins } = parsed.data;
  for (const name of ["typescript", "unicorn", "oxc"]) assert.ok(plugins.includes(name), name);
  assert.ok(jsPlugins.includes("oxclippy"), "Missing oxclippy plugin");
  assert.ok(
    jsPlugins.some((item) => oxray.safeParse(item).success),
    "Missing @rayhanadev/ox plugin",
  );
  const errors = await installed("@rayhanadev/ox");
  const warnings = await installed("oxclippy");
  for (const name of errors) {
    const key = "rayhanadev/" + name;
    assert.equal(rules[key], "error", key + " must be an error");
  }
  for (const name of warnings) {
    const key = "oxclippy/" + name;
    assert.ok(rules[key] === "warn" || rules[key] === "error", "Enable " + key);
  }
  return { oxray: errors.length, oxclippy: warnings.length };
}

const suppression =
  /(?:oxlint|eslint)-disable|@ts-(?:ignore|nocheck|expect-error)|^\s*(?:oxlint|eslint)\s+\S+\s*:/m;
const alternate = /(?:^|\/)(?:\.oxlintrc\.jsonc?|oxlint\.config\.[cm]?[jt]s|\.eslintignore)$/;

/** Git includes new work here while keeping generated bundles and dependencies out. */
export async function checkOxray(root: string) {
  const counts = await configuration(root);
  const listing = await Bun.$`git ls-files --cached --others --exclude-standard -z`
    .cwd(root)
    .text();
  const checked = new Set<string>();
  for (const path of listing.split("\0")) {
    if (!path || path === ".oxlintrc.json") continue;
    const file = Bun.file(join(root, path));
    if (!(await file.exists())) continue;
    assert.ok(!alternate.test(path), "Unexpected lint configuration in " + path);
    if (!/\.[cm]?[jt]sx?$/i.test(path)) continue;
    const source = await file.text();
    const parsed = parseSync(path, source);
    assert.equal(parsed.errors.length, 0, path + " " + parsed.errors[0]?.message);
    for (const comment of parsed.comments) {
      if (!suppression.test(comment.value)) continue;
      const line = source.slice(0, comment.start).split("\n").length;
      assert.fail(path + ":" + line + " Remove the lint or type suppression");
    }
    checked.add(path);
  }
  assert.ok(checked.size > 0, "No source files checked");
  return { ...counts, files: checked.size };
}

if (import.meta.main) {
  const result = await Result.tryPromise(() => checkOxray(join(import.meta.dir, "..")));
  if (Result.isError(result)) {
    console.error(result.error.cause);
    process.exitCode = 1;
  } else {
    console.log("Checked", result.value);
  }
}
