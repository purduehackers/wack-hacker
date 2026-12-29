import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { DEALS_DATA_SOURCE_ID } from "../../constants.ts";
import { queryCrm } from "../../crm-pages.ts";
import { crmQueryInputShape } from "../../shared-constants.ts";

export const list_deals = defineTool({
  description: `List Deal pages in the CRM. Supports Notion filters/sorts against the Deals data source. Call retrieve_crm_schema first to learn the Stage/Priority options.`,
  access: { risk: "read" },
  requires: "NOTION_TOKEN",
  input: z.strictObject(crmQueryInputShape),
  execute: (input) => queryCrm(DEALS_DATA_SOURCE_ID, input),
});
