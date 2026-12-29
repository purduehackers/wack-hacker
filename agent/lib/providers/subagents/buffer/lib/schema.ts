/** @fileoverview Validate Buffer inputs against its GraphQL schema. */
import { panic, Result } from "better-result";
import type { GraphQLField, GraphQLOutputType } from "graphql";
import type { z } from "zod";

/** @fileoverview Restrict caller selections to one operation from the local Buffer schema. */
import { InvalidInput, messageOf } from "../../../../../../shared/core/errors.ts";
import { BUFFER_SCHEMA_SDL } from "./schema-source.ts";

// Eve generates a CommonJS default import for the static GraphQL 17 entry. Node exposes only named exports.
const graphql = await Result.tryPromise(() => import("graphql"));
if (Result.isError(graphql)) panic("Cannot load the Buffer schema validator", graphql.error);
const {
  buildSchema,
  getNamedType,
  isCompositeType,
  isLeafType,
  isObjectType,
  isRequiredArgument,
  isUnionType,
  parse,
  validate,
  visit,
} = graphql.value;

export const bufferSchema = buildSchema(BUFFER_SCHEMA_SDL);

function invalidSelection(...issues: string[]) {
  return new InvalidInput({ subject: "Buffer selection", issues });
}

/** Derive access and request type from the schema so callers cannot relabel a mutation. */
export function operationField(name: string) {
  const query = bufferSchema.getQueryType()?.getFields()[name];
  const mutation = bufferSchema.getMutationType()?.getFields()[name];
  const field = query ?? mutation;
  if (field === undefined) return Result.err(invalidSelection(`Unknown Buffer operation: ${name}`));
  return Result.ok({ field, kind: query === undefined ? "mutation" : "query" } as const);
}

/** Include shallow scalars and connection nodes so callers can paginate without custom selections. */
export function defaultSelection(type: GraphQLOutputType, depth = 0): string {
  const named = getNamedType(type);
  if (isLeafType(named)) return "";
  if (isUnionType(named)) {
    return `__typename ${named
      .getTypes()
      .map((member) => `... on ${member.name} { ${defaultSelection(member, depth)} }`)
      .join(" ")}`;
  }
  if (!isObjectType(named)) return "__typename";
  const candidates = Object.values(named.getFields()).filter(
    (field) => !field.args.some(isRequiredArgument),
  );
  return [
    "__typename",
    ...candidates.flatMap((field) => {
      if (isLeafType(getNamedType(field.type))) return [field.name];
      const connection = ["edges", "node", "pageInfo"].includes(field.name);
      if (depth >= (connection ? 4 : 2)) return [];
      return [`${field.name} { ${defaultSelection(field.type, depth + 1)} }`];
    }),
  ].join(" ");
}

function variablesFor(
  field: GraphQLField<unknown, unknown>,
  variables: Readonly<Record<string, z.JSONType>>,
) {
  const supplied = field.args.filter((arg) => Object.hasOwn(variables, arg.name));
  return {
    declarations: supplied.map((arg) => `$${arg.name}: ${String(arg.type)}`).join(", "),
    arguments: supplied.map((arg) => `${arg.name}: $${arg.name}`).join(", "),
  };
}

/** Reject additional root operations and bound the selection before sending a request. */
export function operationDocument(
  name: string,
  variables: Readonly<Record<string, z.JSONType>>,
  selection?: string,
) {
  const operation = operationField(name);
  if (Result.isError(operation)) return Result.err(operation.error);
  const { field, kind } = operation.value;
  const args = variablesFor(field, variables);
  const declared = args.declarations === "" ? "" : `(${args.declarations})`;
  const supplied = args.arguments === "" ? "" : `(${args.arguments})`;
  const composite = isCompositeType(getNamedType(field.type));
  const defaults = defaultSelection(field.type);
  // Protected default members preserve union errors and ownership information.
  const body = composite
    ? `{ ${selection === undefined ? defaults : `${selection} ${defaults}`} }`
    : "";
  const document = `${kind} WackBuffer${declared} { ${name}${supplied} ${body} }`;
  const parsed = Result.try({
    try: () => parse(document, { maxTokens: 20_000 }),
    catch: (cause) => invalidSelection(messageOf(cause)),
  });
  if (Result.isError(parsed)) return Result.err(parsed.error);
  const ast = parsed.value;
  if (ast.definitions.length !== 1)
    return Result.err(invalidSelection("Expected one Buffer operation"));
  const definition = ast.definitions[0];
  if (definition?.kind !== "OperationDefinition" || definition.selectionSet.selections.length !== 1)
    return Result.err(invalidSelection("Selection cannot add root operations"));
  const root = definition.selectionSet.selections[0];
  if (root?.kind !== "Field" || root.name.value !== name || root.alias !== undefined)
    return Result.err(invalidSelection("Selection changed the root operation"));
  let depth = 0;
  let maxDepth = 0;
  let count = 0;
  visit(ast, {
    Field: {
      enter() {
        depth += 1;
        count += 1;
        maxDepth = Math.max(depth, maxDepth);
      },
      leave() {
        depth -= 1;
      },
    },
  });
  if (maxDepth > 12 || count > 1500)
    return Result.err(invalidSelection("Buffer selection exceeds 12 levels or 1500 fields"));
  const errors = validate(bufferSchema, ast);
  if (errors.length > 0)
    return Result.err(invalidSelection(...errors.map((issue) => issue.message)));
  return Result.ok({ document, kind });
}
