import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectEmail } from "../../projections.ts";

export const get_email = defineTool({
  description: "Fetch a single email blast record by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({ collection: "emails", id });
    return result.map((doc) => JSON.stringify(projectEmail(doc)));
  },
});
