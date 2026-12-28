import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";

export const delete_service_account = defineTool({
  description:
    "Delete a service account permanently. Prefer `update_service_account({ revoked: true })` unless you're sure you don't need the audit trail.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.delete({
      collection: "service-accounts",
      id,
    });
    return result.map((doc) => JSON.stringify({ deleted: true, id: doc.id ?? id }));
  },
});
