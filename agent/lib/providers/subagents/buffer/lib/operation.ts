import { panic, Result } from "better-result";
import { json, z } from "zod";

import { InvalidInput } from "../../../../../../shared/core/errors.ts";
import { saveDataset } from "../../../lib/artifacts/datasets.ts";
import { defineDomainTool } from "../../../lib/policy/domain-tools.ts";
import { executeBuffer } from "./client.ts";
import { paginateBuffer } from "./pagination.ts";
import { operationField } from "./schema.ts";

/** Each generated wrapper keeps the complete upstream argument schema. */
export function defineBufferOperation<S extends z.ZodRawShape>(
  name: string,
  argumentsSchema: z.ZodObject<S>,
) {
  const operation = operationField(name);
  if (Result.isError(operation))
    panic("Buffer tool registry diverged from the schema", operation.error);
  const { field, kind } = operation.value;
  const destructive = name.startsWith("delete");
  return defineDomainTool({
    description: `${field.description ?? name} Complete Buffer API operation. ${destructive ? "Destructive; admin only." : "Organizer only."} Use selection for additional GraphQL response fields.`,
    access: {
      risk: destructive ? "destructive" : kind === "query" ? "read" : "write",
      minRole: destructive ? "admin" : "organizer",
    },
    requires: ["BUFFER_API_KEY", "BUFFER_ORGANIZATION_IDS"],
    input: z.strictObject({
      arguments: argumentsSchema,
      selection: z
        .string()
        .min(1)
        .max(20_000)
        .optional()
        .describe(
          "Optional GraphQL selection inside this operation's result; no operation, aliases, or fragments outside it.",
        ),
      maxPages: z
        .int()
        .min(1)
        .max(10)
        .default(1)
        .describe("Bounded cursor pagination for list queries. Writes must use 1."),
      exportDataset: z
        .boolean()
        .default(false)
        .describe("Save the complete returned JSON for render_chart and return a dataset ID."),
    }),
    execute: async (input, ctx) => {
      if (kind === "mutation" && input.maxPages !== 1)
        return Result.err(
          new InvalidInput({ subject: "maxPages", issues: ["Mutations cannot paginate"] }),
        );
      const variables = z.record(z.string(), json()).safeParse(input.arguments);
      if (!variables.success)
        return Result.err(
          new InvalidInput({
            subject: "Buffer arguments",
            issues: variables.error.issues.map((issue) => issue.message),
          }),
        );
      const response = await paginateBuffer(variables.data, input.maxPages, (pageArgs) =>
        executeBuffer(
          name,
          pageArgs,
          input.selection,
          `${ctx.session.id}:${ctx.callId}`,
          ctx.abortSignal,
        ),
      );
      if (Result.isError(response) || !input.exportDataset) return response;
      const result = response.value;
      const dataset = await saveDataset(
        ctx,
        result,
        `Buffer ${name}`,
        result.complete && result.ok,
      );
      return dataset.map(({ id }) => ({ ...result, datasetId: id }));
    },
  });
}
