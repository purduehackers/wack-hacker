import { expect, test } from "bun:test";

import {
  analyzeSerializationBoundaries,
  checkIntegrationCatalogs,
} from "../lib/serialization-boundaries.ts";

const catalog = "agent/subagents/buffer/tools/catalog.ts";
const registry = "agent/subagents/buffer/lib/registry.ts";
const source = `
import { defineDynamic, defineTool as tool } from "eve/tools";
import { guardToolExecution as guard } from "../../../lib/serialization.ts";
export default defineDynamic(async (ctx) => tool({
  approval: {
    request: async (ctx) => await request(ctx),
    response: async (ctx) => await respond(ctx),
  },
  execute: async (input, ctx) => guard(async () => run(input, ctx)),
}));
`;

test("every registry needs a catalog, including future domains", () => {
  const next = "agent/subagents/next/lib/registry.ts";
  expect(checkIntegrationCatalogs(new Set([catalog, registry, next]))).toEqual({
    count: 2,
    failures: ["agent/subagents/next/tools/catalog.ts is missing"],
  });
  expect(checkIntegrationCatalogs(new Set([catalog])).failures).toContain(registry + " is missing");
  expect(checkIntegrationCatalogs(new Set()).failures).toHaveLength(1);
});

test("a dynamic catalog needs both inline approval callbacks", () => {
  expect(analyzeSerializationBoundaries(source, catalog)).toEqual({
    diagnostics: [],
    toolExecutors: 1,
    stateInitializers: 0,
  });
  for (const property of ["request", "response"]) {
    const indirect = source.replace(property + ": async", property + ": callback, other: async");
    expect(analyzeSerializationBoundaries(indirect, catalog).diagnostics[0]?.message).toContain(
      "approval",
    );
  }
  const legacy = source.replace(/approval: \{[^}]*\}/u, "approval: async (ctx) => request(ctx)");
  expect(analyzeSerializationBoundaries(legacy, catalog).diagnostics[0]?.message).toContain(
    "approval",
  );
});

test("direct integrations have the same inline approval and output requirements", () => {
  const root = "agent/tools/integrations.ts";
  expect(analyzeSerializationBoundaries(source, root).diagnostics).toEqual([]);
  const missing = source.replace("response: async", "missing: async");
  expect(analyzeSerializationBoundaries(missing, root).diagnostics[0]?.message).toContain(
    "approval",
  );
  const bypass = source.replace("guard(async () => run(input, ctx))", "run(input, ctx)");
  expect(analyzeSerializationBoundaries(bypass, root).diagnostics[0]?.message).toContain(
    "guardToolExecution",
  );
});

test("returning an unguarded result fails even after a guard call", () => {
  const unguarded = source.replace(
    "guard(async () => run(input, ctx))",
    "{ guard(fn); return input; }",
  );
  expect(analyzeSerializationBoundaries(unguarded, catalog).diagnostics[0]).toMatchObject({
    line: 9,
    column: 3,
    path: catalog,
    message: expect.stringContaining("guardToolExecution"),
  });
});

test("root tools can use inline methods without catalog approvals", () => {
  const root = `
    import { defineTool } from "eve/tools";
    import { guardToolExecution } from "../lib/serialization.ts";
    defineTool({ async execute({ id }, ctx) { return guardToolExecution(() => run(id, ctx)); } });
  `;
  expect(analyzeSerializationBoundaries(root).diagnostics).toEqual([]);
  const detached = root.replace(/async execute.+/u, "execute: run });");
  expect(analyzeSerializationBoundaries(detached).diagnostics[0]?.message).toContain(
    "inline execute",
  );
});

test("a guarded state initializer cannot cover an unguarded neighbor", () => {
  const state = `
    import { defineState as state } from "eve/context";
    import { assertStateValue as check } from "./serialization.ts";
    state("cache", initialize);
    state<number>("count", () => check(0));
  `;
  const result = analyzeSerializationBoundaries(state);
  expect(result.stateInitializers).toBe(2);
  expect(result.diagnostics).toHaveLength(1);
  expect(result.diagnostics[0]?.line).toBe(4);
});

test("namespace imports cannot hide an unguarded call", () => {
  const imports = 'import * as tools from "eve/tools"; import * as context from "eve/context";';
  expect(analyzeSerializationBoundaries(imports).diagnostics).toHaveLength(2);
});
