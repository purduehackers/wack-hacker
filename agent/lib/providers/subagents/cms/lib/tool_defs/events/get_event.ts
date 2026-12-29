import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectEvent } from "../../projections.ts";

export const get_event = defineTool({
  description: "Fetch a single event by ID.",
  access: { risk: "read" },
  input: z.strictObject({ id: documentId.describe("Event ID") }),
  execute: async ({ id }) => {
    const result = await payload.findByID({ collection: "events", id });
    return result.map((doc) => JSON.stringify(projectEvent(doc)));
  },
});
