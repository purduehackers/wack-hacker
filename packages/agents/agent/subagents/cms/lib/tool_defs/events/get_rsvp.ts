import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectRsvp } from "../../projections.ts";

export const get_rsvp = defineTool({
  description: "Fetch a single RSVP by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({ collection: "rsvps", id });
    return result.map((doc) => JSON.stringify(projectRsvp(doc)));
  },
});
