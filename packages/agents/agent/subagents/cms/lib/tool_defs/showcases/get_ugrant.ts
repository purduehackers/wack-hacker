import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectUgrant } from "../../projections.ts";

export const get_ugrant = defineTool({
  description: "Fetch a single ugrant by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({ collection: "ugrants", id });
    return result.map((doc) => JSON.stringify(projectUgrant(doc)));
  },
});
