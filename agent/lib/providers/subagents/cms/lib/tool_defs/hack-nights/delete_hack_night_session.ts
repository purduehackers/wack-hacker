import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";

export const delete_hack_night_session = defineTool({
  description: "Delete a hack night session record permanently.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.delete({
      collection: "hack-night-sessions",
      id,
    });
    return result.map((doc) => JSON.stringify({ deleted: true, id: doc.id ?? id }));
  },
});
