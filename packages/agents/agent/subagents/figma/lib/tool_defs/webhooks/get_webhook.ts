import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { webhookDetails } from "../../responses.ts";

export const get_webhook = defineTool({
  description: "Get a webhook's details by ID.",
  access: { risk: "read", minRole: "admin" },
  input: z.strictObject({
    webhook_id: z.string().describe("The webhook ID"),
  }),
  execute: ({ webhook_id }) => {
    return figma.request("GET", `/v2/webhooks/${webhook_id}`, webhookDetails);
  },
});
