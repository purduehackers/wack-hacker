import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { notion, resolveDataSourceId } from "../../client.ts";
import {
  dataSourceQuery,
  invalidNotionInput,
  isQueryFilter,
  isQuerySorts,
} from "../../notion-input.ts";
import { cursorPaginationInputShape, notionSortSchema } from "../../shared-constants.ts";

export const query_database = defineTool({
  description: `Query a database with optional filters and sorts. Returns matching pages with their properties. Always call retrieve_database first to understand the schema before building filters. Supports pagination via start_cursor.`,
  access: { risk: "read" },
  input: z.strictObject({
    database_id: z.string().describe("Database UUID"),
    filter: toolJsonObject
      .optional()
      .describe("Notion filter object (see skill guidance for syntax)"),
    sorts: z.array(notionSortSchema).optional(),
    ...cursorPaginationInputShape,
  }),
  execute: async ({ database_id, filter, sorts, page_size, start_cursor }) => {
    if (filter !== undefined && !isQueryFilter(filter)) {
      return invalidNotionInput("Use a property or timestamp condition in each filter branch");
    }
    if (sorts !== undefined && !isQuerySorts(sorts)) {
      return invalidNotionInput("Choose one property or timestamp per sort");
    }
    const dataSourceId = await resolveDataSourceId(database_id);
    if (Result.isError(dataSourceId)) return dataSourceId;
    const params = dataSourceQuery(dataSourceId.value, { filter, sorts, page_size, start_cursor });

    const result = await notion.dataSources.query(params);
    return {
      results: result.results.map((page) => ({
        id: page.id,
        url: "url" in page ? page.url : undefined,
        properties: "properties" in page ? page.properties : undefined,
        created_time: "created_time" in page ? page.created_time : undefined,
        last_edited_time: "last_edited_time" in page ? page.last_edited_time : undefined,
      })),
      has_more: result.has_more,
      next_cursor: result.next_cursor,
    };
  },
});
