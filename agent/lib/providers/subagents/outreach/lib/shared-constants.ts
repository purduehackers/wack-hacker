import { z } from "zod";

import { toolJsonObject } from "../../../lib/schema.ts";
import { cursorPaginationInputShape, notionSortSchema } from "../../notion/lib/shared-constants.ts";

/** All three CRM data sources use Notion filters, sorts and cursor pagination. */
export const crmQueryInputShape = {
  filter: toolJsonObject.optional(),
  sorts: z.array(notionSortSchema).optional(),
  ...cursorPaginationInputShape,
};
