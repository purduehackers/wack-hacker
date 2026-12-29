import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { payload } from "../../client.ts";
import { documentId } from "../../documents.ts";
import { projectEmail } from "../../projections.ts";

export const send_email = defineTool({
  description:
    "Fire the email blast (flips `send: true`, Payload's afterChange hook dispatches the real emails via Cloudflare, then resets send to false). Destructive external side effect — confirm the draft is final before calling.",
  access: { risk: "destructive" },
  input: z.strictObject({ id: documentId }),
  execute: async ({ id }) => {
    const result = await payload.update({
      collection: "emails",
      id,
      data: { send: true },
    });
    return result.map((doc) => JSON.stringify({ triggered: true, ...projectEmail(doc) }));
  },
});
