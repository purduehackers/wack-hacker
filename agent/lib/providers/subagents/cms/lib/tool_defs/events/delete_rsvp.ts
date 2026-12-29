import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";

export const delete_rsvp = defineTool({
  description:
    "Delete an RSVP permanently. Prefer `update_rsvp({ unsubscribed: true })` when the user just wants to opt out — deletion loses the audit trail.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.delete({ collection: "rsvps", id });
    return result.map((doc) => JSON.stringify({ deleted: true, id: doc.id ?? id }));
  },
});
