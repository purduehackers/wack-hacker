import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { shelterProjectFields } from "../../constants.ts";
import { documentId } from "../../documents.ts";
import { projectShelter } from "../../projections.ts";

export const update_shelter_project = defineTool({
  description: "Update a shelter project. Only fields you pass are changed.",
  access: { risk: "write" },
  input: z.strictObject({
    id: documentId,
    ...z.object(shelterProjectFields).partial().shape,
  }),
  execute: async ({ id, image_id, ...rest }) => {
    const data = {
      ...rest,
      ...(image_id !== undefined && { image: image_id }),
    };
    const result = await payload.update({
      collection: "shelter-projects",
      id,
      data,
    });
    return result.map((doc) => JSON.stringify(projectShelter(doc)));
  },
});
