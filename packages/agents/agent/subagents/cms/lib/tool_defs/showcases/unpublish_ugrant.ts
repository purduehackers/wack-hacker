import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectUgrant } from "../../projections.ts";

export const unpublish_ugrant = defineTool({
  description: "Hide a ugrant from the public showcase (visible: false).",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "ugrants",
      id,
      data: { visible: false },
    });
    return result.map((doc) => JSON.stringify(projectUgrant(doc)));
  },
});
