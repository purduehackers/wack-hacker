import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { vercel } from "../../client.ts";
import { pageLimit, TEAM } from "../../constants.ts";

export const list_sandbox_snapshots = defineTool({
  description: "List snapshots captured across the team's sandboxes.",
  access: { risk: "read" },
  input: z.strictObject({
    limit: pageLimit.optional(),
    cursor: z.string().optional().describe("Use pagination.next from the previous page"),
    project: z.string().optional(),
    name: z.string().optional(),
  }),
  execute: async (input) => {
    const result = await vercel().sandboxes.listSessionSnapshots({ ...TEAM, ...input });
    return JSON.stringify(result);
  },
});
