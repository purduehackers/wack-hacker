import { InvalidInput } from "@repo/shared/errors";
import { Result } from "better-result";
import {
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isRequiredArgument,
  isRequiredInputField,
} from "graphql";
import type {
  GraphQLArgument,
  GraphQLInputField,
  GraphQLInputObjectType,
  GraphQLInputType,
  GraphQLSchema,
} from "graphql";

const scalarCode = new Map([
  ["Boolean", "z.boolean()"],
  ["Int", "z.int().min(-2_147_483_648).max(2_147_483_647)"],
  ["Float", "z.number()"],
]);

/** Preserve the full provider input contract and reject cycles that need a lazy schema. */
export function renderBufferInputs(schema: GraphQLSchema) {
  const lines = [
    "/** @fileoverview Run buffer:schema --refresh to regenerate the complete Buffer input contract. */",
    'import { z } from "zod";',
  ];
  const emitted = new Set<string>();
  const active = new Set<string>();
  const cycles = new Set<string>();
  const objectCode = (type: GraphQLInputObjectType) => {
    if (active.has(type.name)) cycles.add(type.name);
    else if (!emitted.has(type.name)) {
      active.add(type.name);
      const members = Object.values(type.getFields()).map(
        (field) => `${JSON.stringify(field.name)}: ${fieldCode(field)}`,
      );
      lines.push(`export const ${type.name}Schema = z.strictObject({${members.join(",")}});`);
      active.delete(type.name);
      emitted.add(type.name);
    }
    return `${type.name}Schema`;
  };
  const typeCode = (type: GraphQLInputType): string => {
    if (isNonNullType(type)) return typeCode(type.ofType).replace(/\.nullable\(\)$/u, "");
    if (isListType(type)) return `z.array(${typeCode(type.ofType)}).max(1000).nullable()`;
    if (isEnumType(type))
      return `z.enum(${JSON.stringify(type.getValues().map((value) => value.name))}).nullable()`;
    if (isInputObjectType(type)) return `${objectCode(type)}.nullable()`;
    return `${scalarCode.get(type.name) ?? "z.string().max(100_000)"}.nullable()`;
  };
  const fieldCode = (field: GraphQLArgument | GraphQLInputField) => {
    const required =
      "parentType" in field ? isRequiredInputField(field) : isRequiredArgument(field);
    return `${typeCode(field.type)}${required ? "" : ".optional()"}${field.description ? `.describe(${JSON.stringify(field.description)})` : ""}`;
  };
  for (const root of [schema.getQueryType(), schema.getMutationType()]) {
    for (const field of Object.values(root?.getFields() ?? {})) {
      const parameters = field.args.map((arg) => `${JSON.stringify(arg.name)}: ${fieldCode(arg)}`);
      lines.push(
        `export const ${field.name}Arguments = z.strictObject({${parameters.join(",")}});`,
      );
    }
  }
  if (cycles.size > 0)
    return Result.err(
      new InvalidInput({
        subject: "Buffer schema",
        issues: [...cycles].map(
          (name) => `Recursive input ${name} requires a reviewed lazy schema`,
        ),
      }),
    );
  return Result.ok(`${lines.join("\n")}\n`);
}

/** Derive a policy for each root operation so the offline check can detect registry drift. */
export function bufferManifest(schema: GraphQLSchema) {
  return [schema.getQueryType(), schema.getMutationType()].flatMap((root, index) =>
    Object.values(root?.getFields() ?? {}).map((field) => ({
      operation: field.name,
      kind: index === 0 ? "query" : "mutation",
      tool: field.name.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
      minRole: field.name.startsWith("delete") ? "admin" : "organizer",
      risk: field.name.startsWith("delete") ? "destructive" : index === 0 ? "read" : "write",
      arguments: field.args.map((arg) => ({ name: arg.name, type: String(arg.type) })),
    })),
  );
}
