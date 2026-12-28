import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectSession } from "../../projections.ts";

export const publish_hack_night_session = defineTool({
  description: "Publish a hack night session (makes it visible on the hack night dashboard).",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "hack-night-sessions",
      id,
      data: { published: true },
    });
    return result.map((doc) => JSON.stringify(projectSession(doc)));
  },
});
