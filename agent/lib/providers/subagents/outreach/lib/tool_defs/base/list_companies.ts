import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { COMPANIES_DATA_SOURCE_ID } from "../../constants.ts";
import { queryCrm } from "../../crm-pages.ts";
import { crmQueryInputShape } from "../../shared-constants.ts";

export const list_companies = defineTool({
  description: `List Company pages in the CRM. Supports Notion filters/sorts against the Companies data source. Call retrieve_crm_schema first to get the exact property names and select options.`,
  access: { risk: "read" },
  requires: "NOTION_TOKEN",
  input: z.strictObject({
    ...crmQueryInputShape,
    filter: crmQueryInputShape.filter.describe(
      "Notion filter object targeting the Companies schema",
    ),
  }),
  execute: (input) => queryCrm(COMPANIES_DATA_SOURCE_ID, input),
});
