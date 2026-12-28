import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectMedia } from "../../projections.ts";

export const get_media = defineTool({
  description: "Fetch a single media asset by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({ collection: "media", id });
    return result.map((doc) => JSON.stringify(projectMedia(doc)));
  },
});
