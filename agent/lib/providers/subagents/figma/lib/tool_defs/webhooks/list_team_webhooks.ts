import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { webhooks } from "../../responses.ts";

export const list_team_webhooks = defineTool({
  description: "List all webhooks configured for the team.",
  access: { risk: "read", minRole: "admin" },
  input: z.strictObject({}),
  execute: async () => {
    const result = await figma.request("GET", `/v2/teams/${figma.teamId}/webhooks`, webhooks);
    return result.map((data) => data.webhooks);
  },
});
