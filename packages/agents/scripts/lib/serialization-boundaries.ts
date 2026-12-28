/**
 * @fileoverview Eve persists tool results and state across steps.
 * Check the authored source because runtime guards only protect paths that call them.
 */

interface SerializationBoundaryDiagnostic {
  readonly column: number;
  readonly line: number;
  readonly message: string;
  readonly path: string;
}

interface SerializationBoundaryAnalysis {
  readonly diagnostics: readonly SerializationBoundaryDiagnostic[];
  readonly stateInitializers: number;
  readonly toolExecutors: number;
}

function importedBindings(source: string, module: RegExp, symbol: string): Set<string> {
  const bindings = new Set<string>();
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/gu)) {
    if (!module.test(match[2] ?? "")) continue;
    for (const entry of (match[1] ?? "").split(",")) {
      const [name, alias] = entry.trim().split(/\s+as\s+/u);
      if (name === symbol) bindings.add(alias ?? name);
    }
  }
  return bindings;
}

function calls(source: string, symbols: ReadonlySet<string>): RegExpExecArray[] {
  if (symbols.size === 0) return [];
  return [...source.matchAll(/([\w$]+)\s*(?:<[^;()]+>)?\s*\(/gu)].filter((call) =>
    symbols.has(call[1] ?? ""),
  );
}

function lineAndColumn(source: string, index: number) {
  const lines = source.slice(0, index).split("\n");
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

function hasInlineApproval(source: string): boolean {
  const approval = /\bapproval\s*:\s*\{((?:[^{}]|\{[^{}]*\})*)\}/u.exec(source)?.[1] ?? "";
  return (
    /(?:^|,)\s*request\s*:\s*async\s*\([^)]*\)\s*=>/u.test(approval) &&
    /(?:^|,)\s*response\s*:\s*async\s*\([^)]*\)\s*=>/u.test(approval)
  );
}

/** Check direct calls and import aliases so a renamed binding cannot skip the guard. */
export function analyzeSerializationBoundaries(
  source: string,
  path = "source.ts",
): SerializationBoundaryAnalysis {
  const defineTools = importedBindings(source, /^eve\/tools$/u, "defineTool");
  const defineStates = importedBindings(
    source,
    /^eve\/(?:context|experimental\/harness)$/u,
    "defineState",
  );
  const serialization = /(?:\/lib\/|^\.\/)serialization\.ts$/u;
  const toolGuards = importedBindings(source, serialization, "guardToolExecution");
  const stateGuards = importedBindings(source, serialization, "assertStateValue");

  const diagnostics: SerializationBoundaryDiagnostic[] = [];
  const report = (index: number, message: string): void => {
    diagnostics.push({ path, ...lineAndColumn(source, index), message });
  };
  for (const match of source.matchAll(
    /import\s*\*\s*as\s+[\w$]+\s*from\s*["']eve\/(?:tools|context|experimental\/harness)["']/gu,
  )) {
    report(match.index, "namespace imports can bypass defineTool/defineState boundary analysis");
  }

  const toolCalls = calls(source, defineTools);
  const signature =
    /\bexecute\s*:\s*(?:async\s*)?\([^)]*\)\s*=>|\basync\s+execute\s*\([^)]*\)\s*(?=\{)/gu;
  const executors = defineTools.size === 0 ? [] : [...source.matchAll(signature)];
  if (toolCalls.length !== executors.length) {
    report(
      toolCalls[0]?.index ?? 0,
      `found ${toolCalls.length} defineTool calls but ${executors.length} inline execute functions`,
    );
  }
  for (const match of executors) {
    const body = source.slice(match.index + match[0].length);
    const guard = /^\s*(?:\{\s*return\s+)?(?:await\s+)?([\w$]+)\s*\(/u.exec(body)?.[1];
    if (!guard || !toolGuards.has(guard)) {
      report(
        match.index,
        "defineTool execute must have one outer return through guardToolExecution",
      );
    }
  }

  const stateCalls = calls(source, defineStates);
  for (const call of stateCalls) {
    const args = source.slice(call.index + call[0].length);
    const guard = /^[^,()]+,\s*\(\s*\)\s*=>\s*(?:\{\s*return\s+)?([\w$]+)\s*\(/u.exec(args)?.[1];
    if (!guard || !stateGuards.has(guard)) {
      report(call.index, "defineState initializer must return directly through assertStateValue");
    }
  }
  if (
    path === "agent/tools/integrations.ts" ||
    /^agent\/subagents\/[^/]+\/tools\/catalog\.ts$/u.test(path)
  ) {
    if (toolCalls.length !== 1) {
      report(0, "each integration catalog must directly author one inline Eve defineTool executor");
    }
    if (!hasInlineApproval(source.slice(toolCalls[0]?.index ?? 0))) {
      report(
        toolCalls[0]?.index ?? 0,
        "Eve approval.request and approval.response must be inline async functions",
      );
    }
  }
  return { diagnostics, toolExecutors: toolCalls.length, stateInitializers: stateCalls.length };
}

/** Pair registries with catalogs so new domains cannot silently skip approval checks. */
export function checkIntegrationCatalogs(files: ReadonlySet<string>) {
  const failures: string[] = [];
  let count = 0;
  for (const path of files) {
    const match = /^(agent\/subagents\/[^/]+)\/(lib\/registry|tools\/catalog)\.ts$/u.exec(path);
    if (!match) continue;
    const isRegistry = match[2] === "lib/registry";
    if (isRegistry) count += 1;
    const pair = isRegistry ? "tools/catalog.ts" : "lib/registry.ts";
    const expected = `${match[1]}/${pair}`;
    if (!files.has(expected)) failures.push(`${expected} is missing`);
  }
  if (count === 0) failures.push("expected at least one integration registry");
  return { count, failures };
}
