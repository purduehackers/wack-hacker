import type { CreateOrganizationTeamData } from "@sentry/api";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const create_team = defineTool({
  description: "Create a new team in the Sentry organization.",
  access: { risk: "write", minRole: "admin" },
  input: z.strictObject({
    name: z.string().describe("Team name"),
    slug: z.string().optional().describe("Team slug (auto-generated from name if omitted)"),
  }),
  execute: async ({ name, slug }) => {
    const body: NonNullable<CreateOrganizationTeamData["body"]> = { name };
    if (slug !== undefined) body.slug = slug;
    const result = await sentryCall(
      "createTeam",
      sentry.createOrganizationTeam({
        path: { organization_id_or_slug: sentryOrg() },
        body,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
