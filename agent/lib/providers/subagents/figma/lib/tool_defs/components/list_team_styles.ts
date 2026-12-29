import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { teamStyles } from "../../responses.ts";

export const list_team_styles = defineTool({
  description: "List published styles (colors, text, effects, grids) across the team. Paginated.",
  access: { risk: "read" },
  input: z.strictObject({
    page_size: z.int().min(1).max(100).optional().describe("Results per page (max 100)"),
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  execute: async ({ page_size, cursor }) => {
    const params = new URLSearchParams();
    if (page_size) params.set("page_size", String(page_size));
    if (cursor) params.set("after", cursor);
    const qs = params.toString();

    const result = await figma.request(
      "GET",
      `/v1/teams/${figma.teamId}/styles${qs ? `?${qs}` : ""}`,
      teamStyles,
    );
    return result.map((data) => data.meta);
  },
});
