/**
 * @fileoverview Validate provider exports once for the migration check and generated documentation.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { ConfirmMode, RiskLevel } from "@repo/shared/db/enums";
import { UserRole } from "@repo/shared/discord";
import { InvariantViolated, messageOf } from "@repo/shared/errors";
import { Result } from "better-result";
import { z } from "zod";

import { parseSkillDoc } from "../../agent/lib/policy/skill-catalog.ts";
import { capabilityRuntime } from "./capability-baseline.ts";

export const subagentsRoot = join(import.meta.dir, "../../agent/subagents");
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u);
const skillSchema = z.strictObject({
  name: identifier,
  minRole: z.enum(UserRole),
  tools: z.array(identifier),
  doc: z
    .string()
    .trim()
    .transform(parseSkillDoc)
    .refine(
      ({ description }) => description.length > 0,
      "Missing description in skill frontmatter",
    ),
});
const toolSpecSchema = z.looseObject({
  description: z.string().trim().min(1),
  access: z.looseObject({
    risk: z.enum(RiskLevel),
    minRole: z.enum(UserRole).optional(),
    confirm: z.enum(ConfirmMode).optional(),
  }),
  requires: z.union([z.string(), z.array(z.string())]).optional(),
  input: z.instanceof(z.ZodType),
  execute: z.function(),
});
const registrySchema = z.strictObject({
  name: identifier,
  base: z.array(identifier),
  skills: z.array(skillSchema),
  tools: z.record(identifier, toolSpecSchema),
  runtime: capabilityRuntime,
});
export type Registry = z.output<typeof registrySchema>;

/** Load the declared registry and actual runtime policy without invoking provider operations. */
export async function readRegistry(name: string) {
  const root = join(subagentsRoot, name);
  const invariant = `Read ${name} capabilities`;
  const loaded = await Result.tryPromise({
    try: async () => {
      const constant = name.toUpperCase().replaceAll("-", "_");
      const definitions = await import(pathToFileURL(join(root, "lib/registry.ts")).href);
      const runtime = await import(pathToFileURL(join(root, "lib/runtime.ts")).href);
      return registrySchema.safeParse({
        name,
        base: definitions[`${constant}_BASE_TOOL_NAMES`],
        skills: definitions[`${constant}_SKILLS`],
        tools: definitions[`${constant}_TOOLS`],
        runtime: runtime[`${constant}_RUNTIME`],
      });
    },
    catch: (cause) => new InvariantViolated({ invariant, detail: messageOf(cause) }),
  });
  if (Result.isError(loaded)) return loaded;
  const registry = loaded.value;
  return registry.success
    ? Result.ok(registry.data)
    : Result.err(new InvariantViolated({ invariant, detail: z.prettifyError(registry.error) }));
}
