import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectSession } from "../../projections.ts";

export const get_hack_night_session = defineTool({
  description: "Fetch a single hack night session by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({
      collection: "hack-night-sessions",
      id,
    });
    return result.map((doc) => JSON.stringify(projectSession(doc)));
  },
});
