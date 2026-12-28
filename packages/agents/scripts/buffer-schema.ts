/**
 * @fileoverview CI compares the reviewed Buffer contract with local sources.
 * Only an explicit refresh can contact Buffer or replace the generated files.
 */

import { join } from "node:path";

import { InvalidInput, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";
import {
  buildClientSchema,
  findBreakingChanges,
  findDangerousChanges,
  getIntrospectionQuery,
  printSchema,
  TypeKind,
} from "graphql";
import type { IntrospectionQuery } from "graphql";
import { format } from "oxfmt";
import { z } from "zod";

import { BUFFER_MANIFEST } from "../agent/subagents/buffer/lib/manifest.ts";
import { BUFFER_TOOLS } from "../agent/subagents/buffer/lib/registry.ts";
import { bufferSchema } from "../agent/subagents/buffer/lib/schema.ts";
import { bufferManifest, renderBufferInputs } from "./lib/buffer-schema.ts";

const root = join(import.meta.dir, "../agent/subagents/buffer/lib");
const inputsPath = join(root, "inputs.ts");
const refresh = process.argv.includes("--refresh");

function failure(detail: string) {
  return new InvalidInput({ subject: "Buffer schema", issues: [detail] });
}

/** Require both roots before GraphQL checks the nested types and references. */
const roots = z.object({
  __schema: z.object({
    queryType: z.object({ name: z.string() }),
    mutationType: z.object({ name: z.string() }),
    types: z.array(z.object({ kind: z.enum(TypeKind), name: z.string() })).min(1),
  }),
});
const introspection = z.object({
  data: z.custom<IntrospectionQuery>((value) => roots.safeParse(value).success),
  errors: z.never().optional(),
});

async function fetchSchema() {
  const key = process.env.BUFFER_API_KEY;
  if (!key) return Result.err(failure("BUFFER_API_KEY is required for live schema refresh"));
  const fetched = await Result.tryPromise({
    try: async () => {
      const response = await fetch("https://api.buffer.com", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: getIntrospectionQuery() }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return Result.err(failure(`Schema request failed: ${response.status}`));
      const payload = introspection.safeParse(await response.json());
      if (!payload.success) return Result.err(failure(z.prettifyError(payload.error)));
      return Result.ok(buildClientSchema(payload.data.data));
    },
    catch: (cause) => failure(messageOf(cause)),
  });
  return Result.flatten(fetched);
}

function checkRegistry(manifest: ReturnType<typeof bufferManifest>) {
  const registry = new Map(Object.entries(BUFFER_TOOLS));
  for (const operation of manifest) {
    const tool = registry.get(operation.tool);
    if (!tool || tool.access.risk !== operation.risk || tool.access.minRole !== operation.minRole)
      return Result.err(failure(`Missing or incorrect policy for ${operation.operation}`));
  }
  if (JSON.stringify(BUFFER_MANIFEST) !== JSON.stringify(manifest))
    return Result.err(failure("Manifest does not match reviewed schema"));
  return Result.ok(
    `Buffer: ${manifest.length} public operations and all input fields covered; policies match.`,
  );
}

const checked = await Result.tryPromise({
  try: async () => {
    const loaded = refresh ? await fetchSchema() : Result.ok(bufferSchema);
    if (loaded.isErr()) return Result.err(loaded.error);
    const next = loaded.value;
    const generated = renderBufferInputs(next);
    if (generated.isErr()) return Result.err(generated.error);
    const inputs = await format(inputsPath, generated.value);
    if (inputs.errors.length > 0)
      return Result.err(failure(inputs.errors.map((error) => error.message).join("\n")));
    const manifest = bufferManifest(next);

    if (!refresh) {
      const committed = await Bun.file(inputsPath).text();
      if (inputs.code !== committed)
        return Result.err(
          failure("Input schema drift in inputs.ts. Regenerate the Buffer inputs."),
        );
      return checkRegistry(manifest);
    }

    console.info(
      JSON.stringify(
        {
          breaking: findBreakingChanges(bufferSchema, next),
          dangerous: findDangerousChanges(bufferSchema, next),
          operations: manifest,
        },
        undefined,
        2,
      ),
    );
    await Bun.write(
      join(root, "schema-source.ts"),
      `// Public Buffer schema, refreshed ${new Date().toISOString().slice(0, 10)}.\nexport const BUFFER_SCHEMA_SDL = ${JSON.stringify(printSchema(next))};\n`,
    );
    await Bun.write(inputsPath, inputs.code);
    await Bun.write(
      join(root, "manifest.ts"),
      `// Reviewed public operations and their Wack Hacker policy.\nexport const BUFFER_MANIFEST = ${JSON.stringify(manifest, undefined, 2)} as const;\n`,
    );
    return Result.ok(
      "Schema and inputs refreshed. Review changes, register any new operations, format, and run buffer:schema again.",
    );
  },
  catch: (cause) => failure(messageOf(cause)),
});
const outcome = Result.flatten(checked);
if (outcome.isErr()) {
  console.error(outcome.error.message);
  process.exitCode = 1;
} else {
  console.info(outcome.value);
}
