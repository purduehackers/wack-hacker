import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectEvent } from "../../projections.ts";

export const unpublish_event = defineTool({
  description: "Mark an event as unpublished (hidden from the website).",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "events",
      id,
      data: { published: false },
    });
    return result.map((doc) => JSON.stringify(projectEvent(doc)));
  },
});
