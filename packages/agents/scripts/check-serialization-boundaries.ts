/**
 * @fileoverview Scan every authored file so new subagents and root tools inherit the same guard checks.
 */

import { join } from "node:path";

import { InvariantViolated, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";

import {
  analyzeSerializationBoundaries,
  checkIntegrationCatalogs,
} from "./lib/serialization-boundaries.ts";

const scan = await Result.tryPromise({
  try: async () => {
    const cwd = join(import.meta.dir, "..");
    const files = new Set<string>();
    const failures: string[] = [];
    let toolExecutors = 0;
    let stateInitializers = 0;
    for await (const path of new Bun.Glob("agent/**/*.ts").scan({
      cwd,
      dot: true,
      onlyFiles: true,
    })) {
      files.add(path);
      const source = await Bun.file(join(cwd, path)).text();
      const analysis = analyzeSerializationBoundaries(source, path);
      toolExecutors += analysis.toolExecutors;
      stateInitializers += analysis.stateInitializers;
      for (const { line, column, message } of analysis.diagnostics) {
        failures.push(`${path}:${line}:${column}: ${message}`);
      }
    }

    const catalogs = checkIntegrationCatalogs(files);
    failures.push(...catalogs.failures);
    if (toolExecutors === 0) failures.push("expected at least one defineTool executor");
    return { failures, toolExecutors, stateInitializers, integrationCatalogs: catalogs.count };
  },
  catch: (cause) =>
    new InvariantViolated({ invariant: "read all agent sources", detail: messageOf(cause) }),
});

if (scan.isErr()) {
  console.error(scan.error.message);
  process.exitCode = 1;
} else if (scan.value.failures.length > 0) {
  console.error(
    "serialization boundary invariant failed:\n" + scan.value.failures.sort().join("\n"),
  );
  process.exitCode = 1;
} else {
  const { toolExecutors, stateInitializers, integrationCatalogs } = scan.value;
  console.info(
    `serialization boundaries: ${toolExecutors} defineTool executors and ` +
      `${stateInitializers} defineState initializers guarded; ` +
      `${integrationCatalogs} integration catalogs remain inline`,
  );
}
