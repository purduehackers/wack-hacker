import type {
  CreatePageResponse,
  GetPageResponse,
  QueryDataSourceResponse,
} from "@notionhq/client/build/src/api-endpoints";
import type { z } from "zod";

import { notion } from "./client.ts";
import {
  dataSourceQuery,
  invalidNotionInput,
  isQueryFilter,
  isQuerySorts,
} from "./notion-input.ts";
import type { crmQueryInputShape } from "./shared-constants.ts";

type CrmPage = QueryDataSourceResponse["results"][number] | GetPageResponse | CreatePageResponse;
type CrmQuery = z.output<z.ZodObject<typeof crmQueryInputShape>>;

/** Keep the same fields for single pages and paginated CRM results. */
export function summarizePage(page: CrmPage) {
  return {
    id: page.id,
    url: "url" in page ? page.url : undefined,
    properties: "properties" in page ? page.properties : undefined,
    created_time: "created_time" in page ? page.created_time : undefined,
    last_edited_time: "last_edited_time" in page ? page.last_edited_time : undefined,
  };
}

/** Validate Notion filters and sorts before requesting a page of CRM rows. */
export async function queryCrm(
  sourceId: string,
  { filter, sorts, page_size, start_cursor }: CrmQuery,
) {
  if (filter !== undefined && !isQueryFilter(filter)) {
    return invalidNotionInput("Supply a condition for each CRM property or timestamp filter");
  }
  if (sorts !== undefined && !isQuerySorts(sorts)) {
    return invalidNotionInput("Choose one property or timestamp per CRM sort");
  }
  const result = await notion.dataSources.query(
    dataSourceQuery(sourceId, { filter, sorts, page_size, start_cursor }),
  );
  return {
    results: result.results.map(summarizePage),
    has_more: result.has_more,
    next_cursor: result.next_cursor,
  };
}
