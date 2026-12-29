/**
 * @fileoverview Check the links between Eve registries, tool files, skill documents and role policy.
 * A registry can pass type checks even if a migration removes a skill or restricts a member's tools.
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { UserRole } from "@repo/shared/discord";
import { InvariantViolated, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";
import { z } from "zod";

import { proposalSchema } from "../agent/lib/policy/approval-copy.ts";
import { capabilityPaths, compareCapabilities } from "./lib/capability-baseline.ts";
import { readRegistry, subagentsRoot, type Registry } from "./lib/capability-registry.ts";
import { catalogPrincipal, compareCatalog } from "./lib/catalog-parity.ts";
import { normalizeReadme, renderSubagentReadme } from "./lib/subagent-readme.ts";

const baseline = join(import.meta.dir, "../capabilities/migration-baseline.json");
function failure(invariant: string, cause: unknown) {
  return new InvariantViolated({ invariant, detail: messageOf(cause) });
}

function duplicates(label: string, entries: readonly string[]) {
  const repeated = entries.filter((entry, index) => entries.indexOf(entry) !== index);
  return repeated.length > 0 ? [`${label} contains duplicates: ${repeated.join(", ")}`] : [];
}

/** Muse rejects the entire turn if one tool has a recursive input. */
function checkInputs({ tools }: Registry) {
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(tools)) {
    const schema = Result.try({
      try: () => z.toJSONSchema(proposalSchema(spec), { io: "input", cycles: "throw" }),
      catch: (cause) => failure(`Cannot serialize ${name} for the model`, cause),
    });
    if (Result.isError(schema)) problems.push(schema.error.message);
  }
  return problems;
}

/** A tool can belong to several skills, but only one file should define it. */
function checkTools({ base, skills, tools }: Registry, files: ReadonlySet<string>) {
  const bundles = skills.map((skill) => [skill.name, skill.tools] as const);
  if (base.length > 0) bundles.push(["base", base]);
  const claims = new Map<string, Set<string>>();
  const problems: string[] = [];
  for (const [bundle, names] of bundles) {
    problems.push(...duplicates(`${bundle} tools`, names));
    for (const name of names) {
      if (!Object.hasOwn(tools, name)) problems.push(`${bundle} references unknown tool ${name}`);
      claims.set(name, (claims.get(name) ?? new Set()).add(bundle));
    }
  }
  for (const name of Object.keys(tools)) {
    if (!claims.has(name)) problems.push(`${name} lacks skill or base coverage`);
  }

  problems.push(
    ...checkToolLayout(files, new Set(bundles.map(([name]) => name)), claims, Object.keys(tools)),
  );
  return problems;
}

function checkToolLayout(
  files: ReadonlySet<string>,
  bundles: ReadonlySet<string>,
  claims: ReadonlyMap<string, ReadonlySet<string>>,
  names: readonly string[],
) {
  const problems: string[] = [];
  const prefix = "lib/tool_defs/";
  const seen = new Set<string>();
  for (const path of files) {
    if (!path.startsWith(prefix) || path === prefix) continue;
    const [bundle, file] = path.slice(prefix.length).split("/");
    if (!bundle || file === undefined || !bundles.has(bundle)) {
      problems.push(`${path} matches no skill or base bundle`);
      continue;
    }
    if (!file.endsWith(".ts")) continue;
    const tool = file.slice(0, -3);
    if (seen.has(tool)) problems.push(`Multiple definitions for ${tool}`);
    seen.add(tool);
    if (!claims.get(tool)?.has(bundle)) problems.push(`${bundle} does not list ${tool}`);
  }
  for (const tool of names) {
    if (!seen.has(tool)) problems.push(`No tool_defs file for ${tool}`);
  }
  return problems;
}

function checkDocs(registry: Registry, files: ReadonlySet<string>, existing: string) {
  const { skills } = registry;
  const problems = duplicates(
    "Skill names",
    skills.map((entry) => entry.name),
  );
  const expectedDocs = new Set(skills.map((skill) => `lib/skill_defs/${skill.name}.md`));
  for (const path of files) {
    if (path.startsWith("lib/skill_defs/") && path.endsWith(".md") && !expectedDocs.has(path))
      problems.push(`${path} has no registry entry`);
  }
  for (const path of expectedDocs) {
    if (!files.has(path)) problems.push(`Missing ${path}`);
  }
  const expected = renderSubagentReadme(registry, existing);
  if (normalizeReadme(expected) !== normalizeReadme(existing))
    problems.push("README.md is stale. Run `bun run readmes`.");
  return problems;
}

function inspectDomain(name: string) {
  const root = join(subagentsRoot, name);
  return Result.tryPromise({
    try: async () => {
      const entries = await readdir(root, { withFileTypes: true, recursive: true });
      const files = new Set(
        entries.map((entry) => {
          const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
          return entry.isDirectory() ? `${path}/` : path;
        }),
      );
      const problems: string[] = [];
      for (const path of ["agent.ts", "instructions.md"]) {
        if (!files.has(path)) problems.push(`Missing ${path}`);
      }
      const providerFiles = [
        "lib/registry.ts",
        "lib/runtime.ts",
        "skills/catalog.ts",
        "tools/catalog.ts",
      ];
      if (!providerFiles.some((path) => files.has(path))) return { name, problems };
      for (const path of providerFiles) {
        if (!files.has(path)) problems.push(`Missing ${path}`);
      }
      if (problems.length > 0) return { name, problems };

      const loaded = await readRegistry(name);
      if (Result.isError(loaded)) return { name, problems: [loaded.error.message] };
      const registry = loaded.value;
      const readme = await Bun.file(join(root, "README.md")).text();
      problems.push(
        ...checkInputs(registry),
        ...checkTools(registry, files),
        ...checkDocs(registry, files, readme),
      );
      if (problems.length > 0) return { name, problems };
      return {
        name,
        problems,
        registry,
        paths: capabilityPaths(registry),
        tools: Object.keys(registry.tools).length,
        skills: registry.skills.length,
      };
    },
    catch: (cause) => failure(`Read ${name} capabilities`, cause),
  });
}

/** Compare direct discovery with the provider registries on each role boundary. */
function inspectCatalog(registries: readonly Registry[]) {
  return Result.tryPromise({
    try: async () => {
      const { integrationTools } = await import("../agent/tools/integrations.ts");
      const { integrationSkills } = await import("../agent/skills/integrations.ts");
      const issues: string[] = [];
      for (const role of [undefined, ...Object.values(UserRole)]) {
        const current = role === undefined ? undefined : catalogPrincipal(role);
        const tools = await integrationTools(current);
        const skills = integrationSkills(current);
        issues.push(...compareCatalog(registries, role, tools, skills));
      }
      return issues;
    },
    catch: (cause) => failure("Resolve provider catalog", cause),
  });
}

async function checkCapabilities() {
  const subagents = await Result.tryPromise({
    try: async () =>
      (await readdir(subagentsRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(),
    catch: (cause) => failure("Find Eve subagents", cause),
  });
  if (Result.isError(subagents)) return subagents;
  const [reports, errors] = Result.partition(await Promise.all(subagents.value.map(inspectDomain)));
  const problems = errors.map((error) => error.message);
  const paths = new Map<string, UserRole>();
  const registries: Registry[] = [];
  const summary: string[] = [];
  let tools = 0;
  let skills = 0;
  for (const report of reports) {
    for (const issue of report.problems) problems.push(`${report.name}: ${issue}`);
    if (report.paths === undefined) continue;
    registries.push(report.registry);
    for (const [path, role] of report.paths) paths.set(path, role);
    summary.push(`${report.name}: ${report.tools} tools / ${report.skills} skills`);
    tools += report.tools;
    skills += report.skills;
  }
  if (problems.length > 0)
    return Result.err(
      new InvariantViolated({ invariant: "Capability definitions", detail: problems.join("\n") }),
    );
  const catalog = await inspectCatalog(registries);
  if (Result.isError(catalog)) return catalog;
  if (catalog.value.length > 0)
    return Result.err(
      new InvariantViolated({
        invariant: "Direct provider access",
        detail: catalog.value.join("\n"),
      }),
    );
  if (Bun.argv.includes("--json")) {
    const ordered = [...paths].sort(([left], [right]) => left.localeCompare(right, "en"));
    return Result.ok(JSON.stringify(Object.fromEntries(ordered), undefined, 2));
  }
  const expected = await Result.tryPromise({
    try: async () => await Bun.file(baseline).json(),
    catch: (cause) => failure("Read capability baseline", cause),
  });
  if (Result.isError(expected)) return expected;
  const drift = compareCapabilities(paths, expected.value);
  if (drift.length > 0)
    return Result.err(
      new InvariantViolated({ invariant: "Capability access", detail: drift.join("\n") }),
    );
  summary.push(
    `capabilities: ${summary.length} native domains, ${tools} tools, ${skills} skills, ${subagents.value.length} subagents`,
  );
  return Result.ok(summary.join("\n"));
}

const report = await checkCapabilities();
if (Result.isError(report)) {
  console.error(report.error.message);
  process.exitCode = 1;
} else {
  console.info(report.value);
}
