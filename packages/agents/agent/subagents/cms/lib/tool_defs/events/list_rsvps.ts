import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { paginationQuery, payload, projectPage } from "../../client.ts";
import { paginationInputShape } from "../../constants.ts";
import { documentId } from "../../documents.ts";
import { projectRsvp } from "../../projections.ts";

export const list_rsvps = defineTool({
  description:
    "List RSVPs across events. Optionally filter by event_id, email, or unsubscribed flag. Useful for attendance reports and unsubscribe audits.",
  access: { risk: "read" },
  input: z.strictObject({
    ...paginationInputShape,
    event_id: documentId.optional(),
    email: z.email().optional(),
    unsubscribed: z.boolean().optional().describe("Filter by unsubscribed status (true/false)"),
  }),
  execute: async ({ event_id, email, unsubscribed, ...input }) => {
    const where = {
      ...(event_id !== undefined && { event: { equals: event_id } }),
      ...(email !== undefined && { email: { equals: email } }),
      ...(unsubscribed !== undefined && { unsubscribed: { equals: unsubscribed } }),
    };
    const res = await payload.find({
      collection: "rsvps",
      ...paginationQuery(input),
      where,
    });
    return res.map((page) => projectPage(page, projectRsvp));
  },
});
