import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { userFields } from "../../constants.ts";
import { projectUser } from "../../projections.ts";

export const create_user = defineTool({
  description:
    "Invite a new CMS user. Assigns the given roles. Role hierarchy is enforced server-side (admin implies editor implies viewer).",
  access: { risk: "destructive", minRole: "admin" },
  input: z.strictObject(userFields),
  execute: async ({ email, password, roles }) => {
    const result = await payload.create({
      collection: "users",
      data: { email, password, roles },
    });
    return result.map((doc) => JSON.stringify(projectUser(doc)));
  },
});
