#!/usr/bin/env bun

/** @fileoverview Detect missing migrations, skipped journal entries and destructive SQLite changes before merge. */

import { cp, mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";
import { $ } from "bun";

import { InvalidInput, messageOf } from "../src/errors.ts";
import { repositoryMigrations } from "./migrations.ts";

const BASE = process.argv[2] ?? "origin/main";
const MIGRATIONS = "packages/shared/migrations";

interface Finding {
  readonly kind: "destructive" | "rewrite" | "constraint" | "unclassified";
  readonly file: string;
  readonly statement: string;
  readonly why: string;
}

/** Statement shapes that drop or rewrite data rather than adding to it. */
const RULES: ReadonlyArray<{
  readonly kind: Finding["kind"];
  readonly pattern: RegExp;
  readonly why: string;
}> = [
  { kind: "destructive", pattern: /\bDROP\s+TABLE\b/iu, why: "drops a table and everything in it" },
  {
    kind: "destructive",
    pattern: /\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?:COLUMN\s+)?\S/iu,
    why: "drops a column and its values",
  },
  { kind: "destructive", pattern: /\bDELETE\s+FROM\b/iu, why: "deletes rows" },
  {
    kind: "rewrite",
    pattern: /\bCREATE\s+TABLE\b\s+`?__new_/iu,
    why: "drizzle rebuilds the table; the old one is dropped once rows are copied",
  },
  {
    kind: "constraint",
    pattern: /\bADD\s+(?:COLUMN\s+)?[\s\S]*\bNOT\s+NULL\b(?![\s\S]*\bDEFAULT\b)/iu,
    why: "adds a NOT NULL column with no default, which fails on a non-empty table",
  },
  {
    kind: "constraint",
    pattern: /\bCREATE\s+UNIQUE\s+INDEX\b/iu,
    why: "adds a uniqueness constraint that existing duplicate rows would violate",
  },
];

const SAFE =
  /^\s*(CREATE\s+TABLE(?!\s+`?__new_)|CREATE\s+INDEX|ALTER\s+TABLE[\s\S]*\bADD\b|INSERT\s+INTO|PRAGMA|DROP\s+INDEX)/iu;

function classify(file: string, sql: string): Finding[] {
  const parsed = sql
    .split(/-->\s*statement-breakpoint|;\s*$/gmu)
    .map((entry) => entry.replaceAll(/^\s*--.*$/gmu, "").trim())
    .filter((entry) => entry.length > 0);

  return parsed.flatMap((statement): Finding[] => {
    for (const rule of RULES) {
      if (rule.pattern.test(statement)) {
        return [{ kind: rule.kind, file, statement, why: rule.why }];
      }
    }
    return SAFE.test(statement)
      ? []
      : [{ kind: "unclassified", file, statement, why: "not recognised by this reviewer" }];
  });
}

function summarize(statement: string): string {
  const single = statement.replaceAll(/\s+/gu, " ").trim();
  return single.length > 160 ? `${single.slice(0, 157)}…` : single;
}

/** Migration files this branch adds on top of the base ref. */
async function addedMigrations(): Promise<string[]> {
  const diff = await $`git diff --name-only --diff-filter=A ${BASE}...HEAD -- ${MIGRATIONS}`
    .quiet()
    .text();
  return diff
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".sql"));
}

/**
 * Generate against a private copy so review never overwrites local changes.
 * Explicit flags keep the CLI independent of deployment credentials.
 */
async function missingMigration(): Promise<boolean> {
  const comparison = await Result.tryPromise({
    try: async () => {
      await using scratch = await mkdtempDisposable(join(tmpdir(), "wack-migrations-"));
      const directory = join(scratch.path, "migrations");
      await cp(MIGRATIONS, directory, { recursive: true });
      const journal = join(directory, "meta/_journal.json");
      const before = await Bun.file(journal).text();
      const cli = join(import.meta.dir, "../node_modules/.bin/drizzle-kit");
      const schema = join(import.meta.dir, "../src/db/schemas/*.ts");
      const generated = await $`${cli} generate --dialect turso --schema ${schema} --out migrations`
        .cwd(scratch.path)
        .quiet();
      return {
        changed: before !== (await Bun.file(journal).text()),
        output: generated.text(),
        diagnostics: generated.stderr.toString(),
      };
    },
    catch: (cause) =>
      new InvalidInput({ subject: "schema comparison", issues: [messageOf(cause)] }),
  });
  if (comparison.isErr()) {
    console.error(comparison.error.message);
    process.exit(1);
  }
  const { changed, output, diagnostics } = comparison.value;
  // Some Drizzle errors still exit zero. Require evidence of a successful comparison.
  if (!changed && !output.includes("No schema changes")) {
    console.error("Could not verify schema drift.", output, diagnostics);
    process.exit(1);
  }
  return changed;
}

const migrations = repositoryMigrations();
if (migrations.isErr()) {
  console.error(migrations.error.message);
  process.exit(1);
}
const added = await addedMigrations();
const missing = await missingMigration();
const findings = (
  await Promise.all(
    added.map(async (file) =>
      classify(file.replace(`${MIGRATIONS}/`, ""), await Bun.file(file).text()),
    ),
  )
).flat();

const blocking = findings.filter(
  (finding) => finding.kind === "destructive" || finding.kind === "rewrite",
);

const lines: string[] = ["## Database migration review", ""];

if (missing) {
  lines.push(
    "> [!CAUTION]",
    "> **The schema changed but no migration carries it.** `drizzle-kit generate`",
    "> produces a file on this branch, so `db:migrate` would apply nothing while the",
    "> code expects the new shape. Run `bun run db:generate` in `packages/shared`",
    "> and commit the result.",
    "",
  );
} else if (added.length === 0) {
  lines.push("No migrations added on this branch.", "");
} else {
  lines.push(
    `${added.length} migration(s) added: ${added.map((f) => `\`${f.split("/").pop()}\``).join(", ")}`,
    "",
  );
}

if (findings.length > 0) {
  lines.push("| Severity | File | Statement | Why |", "| --- | --- | --- | --- |");
  for (const finding of findings) {
    const badge =
      finding.kind === "destructive"
        ? "**data loss**"
        : finding.kind === "rewrite"
          ? "**table rewrite**"
          : finding.kind === "constraint"
            ? "constraint"
            : "unclassified";
    lines.push(
      `| ${badge} | \`${finding.file}\` | \`${summarize(finding.statement)}\` | ${finding.why} |`,
    );
  }
  lines.push("");
} else if (added.length > 0) {
  lines.push("Every statement is additive: new tables, new columns, or new indexes.", "");
}

if (blocking.length > 0) {
  lines.push(
    "> [!WARNING]",
    `> ${blocking.length} statement(s) would drop or rebuild existing data. Production`,
    "> migrates automatically on merge, so this needs a deliberate decision:",
    "> confirm the restore point, or split the change so the destructive half ships",
    "> separately.",
    "",
  );
}

console.log(lines.join("\n"));

const outputPath = process.env["GITHUB_OUTPUT"];
if (outputPath !== undefined) {
  await Bun.write(
    outputPath,
    `${await Bun.file(outputPath).text()}blocking=${blocking.length > 0 || missing}\n`,
  );
}
if (missing) process.exit(1);
