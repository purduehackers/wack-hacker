import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { rsvpFields } from "../../constants.ts";
import { documentId } from "../../documents.ts";
import { projectRsvp } from "../../projections.ts";

export const update_rsvp = defineTool({
  description:
    "Update an RSVP. Commonly used to toggle `unsubscribed: true` when someone asks off the list.",
  access: { risk: "write" },
  input: z.strictObject({ id: documentId, ...z.object(rsvpFields).partial().shape }),
  execute: async ({ id, event_id, ...rest }) => {
    const data = {
      ...rest,
      ...(event_id !== undefined && { event: event_id }),
    };
    const result = await payload.update({
      collection: "rsvps",
      id,
      data,
    });
    return result.map((doc) => JSON.stringify(projectRsvp(doc)));
  },
});
