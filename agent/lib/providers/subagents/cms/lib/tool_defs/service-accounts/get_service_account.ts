import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectServiceAccount } from "../../projections.ts";

export const get_service_account = defineTool({
  description: "Fetch a single service account by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({
      collection: "service-accounts",
      id,
    });
    return result.map((doc) => JSON.stringify(projectServiceAccount(doc)));
  },
});
