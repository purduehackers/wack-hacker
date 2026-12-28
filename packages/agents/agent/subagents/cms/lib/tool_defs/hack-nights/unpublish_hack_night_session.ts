import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectSession } from "../../projections.ts";

export const unpublish_hack_night_session = defineTool({
  description: "Unpublish a hack night session.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "hack-night-sessions",
      id,
      data: { published: false },
    });
    return result.map((doc) => JSON.stringify(projectSession(doc)));
  },
});
