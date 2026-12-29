import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { paginationQuery, payload, projectPage } from "../../client.ts";
import { paginationInputShape } from "../../constants.ts";
import { projectMedia } from "../../projections.ts";

export const list_media = defineTool({
  description:
    "List media assets uploaded to Payload CMS. Supports filtering by `source` ('manual' / 'hack-night' / 'discord-drop') and `batch_id` (to group a bot upload batch).",
  access: { risk: "read" },
  input: z.strictObject({
    ...paginationInputShape,
    source: z.string().optional(),
    batch_id: z.string().optional(),
  }),
  execute: async ({ source, batch_id, ...input }) => {
    const where = {
      ...(source !== undefined && { source: { equals: source } }),
      ...(batch_id !== undefined && { batchId: { equals: batch_id } }),
    };
    const res = await payload.find({
      collection: "media",
      ...paginationQuery(input),
      where,
    });
    return res.map((page) => projectPage(page, projectMedia));
  },
});
