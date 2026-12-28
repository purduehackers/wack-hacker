import type { UpdateTeamData } from "@sentry/api";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const update_team = defineTool({
  description: "Update a Sentry team's name or slug.",
  access: { risk: "write", minRole: "admin" },
  input: z.strictObject({
    team_slug: z.string().describe("Current team slug"),
    name: z.string().optional().describe("New team name"),
    slug: z.string().optional().describe("New team slug"),
  }),
  execute: async ({ team_slug, name, slug }) => {
    const body: NonNullable<UpdateTeamData["body"]> = { slug: slug ?? team_slug };
    if (name !== undefined) body.name = name;
    const result = await sentryCall(
      "updateTeam",
      sentry.updateTeam({
        path: {
          organization_id_or_slug: sentryOrg(),
          team_id_or_slug: team_slug,
        },
        body,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
