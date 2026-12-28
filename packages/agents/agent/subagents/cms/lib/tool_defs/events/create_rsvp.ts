import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { rsvpFields } from "../../constants.ts";
import { projectRsvp } from "../../projections.ts";

export const create_rsvp = defineTool({
  description: "Create an RSVP for an event on behalf of a user.",
  access: { risk: "write" },
  input: z.strictObject(rsvpFields),
  execute: async ({ event_id, email, name, unsubscribed }) => {
    const result = await payload.create({
      collection: "rsvps",
      data: {
        event: event_id,
        email,
        name,
        unsubscribed: unsubscribed ?? false,
      },
    });
    return result.map((doc) => JSON.stringify(projectRsvp(doc)));
  },
});
