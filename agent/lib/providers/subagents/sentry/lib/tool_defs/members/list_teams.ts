import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const list_teams = defineTool({
  description:
    "List teams in the Sentry organization. Returns slug, name, member count, and date created.",
  access: { risk: "read" },
  input: z.strictObject({
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  execute: async ({ cursor }) => {
    const result = await sentryCall(
      "listTeams",
      sentry.listOrganizationTeams({
        path: { organization_id_or_slug: sentryOrg() },
        query: cursor === undefined ? {} : { cursor },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify(
      data.map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        dateCreated: t.dateCreated,
        memberCount: t.memberCount,
      })),
    );
  },
});
