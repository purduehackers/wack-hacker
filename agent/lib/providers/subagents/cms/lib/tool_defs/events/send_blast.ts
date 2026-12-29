import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectEvent } from "../../projections.ts";

export const send_blast = defineTool({
  description:
    "Fire the email blast for this event to all active RSVPs (sets `send: true`). Payload's afterChange hook sends the real emails via Cloudflare and resets `send` to false afterwards. Destructive external side effect — use only after explicit confirmation.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "events",
      id,
      data: { send: true },
    });
    return result.map((doc) => JSON.stringify({ triggered: true, ...projectEvent(doc) }));
  },
});
