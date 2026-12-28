import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";

export const delete_user = defineTool({
  description:
    "Remove a CMS user permanently. Loses their sessions and audit trail — prefer updating roles to strip access when possible.",
  access: { risk: "destructive", minRole: "admin" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.delete({
      collection: "users",
      id,
    });
    return result.map((doc) => JSON.stringify({ deleted: true, id: doc.id ?? id }));
  },
});
