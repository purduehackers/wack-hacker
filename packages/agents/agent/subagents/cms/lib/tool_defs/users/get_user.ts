import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectUser } from "../../projections.ts";

export const get_user = defineTool({
  description: "Fetch a single CMS user by ID.",
  access: { risk: "read", minRole: "admin" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({
      collection: "users",
      id,
    });
    return result.map((doc) => JSON.stringify(projectUser(doc)));
  },
});
