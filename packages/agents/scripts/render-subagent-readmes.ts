/**
 * @fileoverview Refresh changed provider tables using the same registries and roles as check:capabilities.
 */
import { join } from "node:path";

import { InvariantViolated, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";

import { readRegistry, subagentsRoot } from "./lib/capability-registry.ts";
import { normalizeReadme, renderSubagentReadme } from "./lib/subagent-readme.ts";

const report = await Result.tryPromise({
  try: async () => {
    let written = 0;
    let scanned = 0;
    const errors: string[] = [];
    const registries = new Bun.Glob("*/lib/registry.ts");
    for await (const path of registries.scan({ cwd: subagentsRoot })) {
      const domain = path.slice(0, path.indexOf("/"));
      scanned += 1;
      const registry = await readRegistry(domain);
      if (Result.isError(registry)) {
        errors.push(registry.error.message);
        continue;
      }
      const file = Bun.file(join(subagentsRoot, domain, "README.md"));
      const existing = (await file.exists()) ? await file.text() : undefined;
      const next = renderSubagentReadme(registry.value, existing);
      if (existing === undefined || normalizeReadme(next) !== normalizeReadme(existing)) {
        await Bun.write(file, next);
        written += 1;
      }
    }
    return { written, scanned, errors };
  },
  catch: (cause) =>
    new InvariantViolated({ invariant: "Render provider READMEs", detail: messageOf(cause) }),
});

if (Result.isError(report)) {
  console.error(report.error.message);
  process.exitCode = 1;
} else if (report.value.errors.length > 0) {
  console.error(report.value.errors.join("\n"));
  process.exitCode = 1;
} else {
  console.info(
    `readmes: ${report.value.written} written, ${report.value.scanned} subagents scanned`,
  );
}
