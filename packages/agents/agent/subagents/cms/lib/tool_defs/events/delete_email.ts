import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";

export const delete_email = defineTool({
  description: "Delete an email draft record permanently.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.delete({ collection: "emails", id });
    return result.map((doc) => JSON.stringify({ deleted: true, id: doc.id ?? id }));
  },
});
