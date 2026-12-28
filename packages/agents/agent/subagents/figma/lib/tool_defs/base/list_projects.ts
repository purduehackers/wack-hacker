import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { projects } from "../../responses.ts";

export const list_projects = defineTool({
  description: "List all projects in the team. Returns project IDs and names.",
  access: { risk: "read" },
  input: z.strictObject({}),
  execute: async () => {
    const result = await figma.request("GET", `/v1/teams/${figma.teamId}/projects`, projects);
    return result.map((data) => data.projects);
  },
});
