import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { CONTACTS_DATA_SOURCE_ID } from "../../constants.ts";
import { queryCrm } from "../../crm-pages.ts";
import { crmQueryInputShape } from "../../shared-constants.ts";

export const list_contacts = defineTool({
  description: `List Contact pages in the CRM. Supports Notion filters/sorts against the Contacts data source. Call retrieve_crm_schema first to get exact property names and select options.`,
  access: { risk: "read" },
  requires: "NOTION_TOKEN",
  input: z.strictObject(crmQueryInputShape),
  execute: (input) => queryCrm(CONTACTS_DATA_SOURCE_ID, input),
});
