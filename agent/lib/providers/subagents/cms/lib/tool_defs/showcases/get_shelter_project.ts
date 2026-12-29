import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectShelter } from "../../projections.ts";

export const get_shelter_project = defineTool({
  description: "Fetch a single shelter project by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.findByID({
      collection: "shelter-projects",
      id,
    });
    return result.map((doc) => JSON.stringify(projectShelter(doc)));
  },
});
