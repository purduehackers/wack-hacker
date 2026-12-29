import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";
import { memberProjectionSchema } from "../../constants.ts";

export const get_member = defineTool({
  description: "Get full details for a Sentry organization member by their member ID.",
  access: { risk: "read" },
  input: z.strictObject({
    member_id: z.string().describe("Member ID"),
  }),
  execute: async ({ member_id }) => {
    const result = await sentryCall(
      "getMember",
      sentry.getOrganizationMember({
        path: {
          organization_id_or_slug: sentryOrg(),
          member_id,
        },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const d = result.value;
    const projection = memberProjectionSchema.safeParse(d).data;
    return JSON.stringify({
      id: d.id,
      email: d.email,
      name: d.name,
      role: d.orgRole,
      roleName: projection?.roleName,
      pending: d.pending,
      expired: d.expired,
      dateCreated: d.dateCreated,
      user: d.user,
      teams: d.teams,
    });
  },
});
