import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";
import { memberProjectionSchema } from "../../constants.ts";

export const list_members = defineTool({
  description:
    "List members in the Sentry organization. Returns name, email, role, pending status, and team slugs.",
  access: { risk: "read" },
  input: z.strictObject({
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  execute: async ({ cursor }) => {
    const result = await sentryCall(
      "listMembers",
      sentry.listOrganizationMembers({
        path: { organization_id_or_slug: sentryOrg() },
        query: cursor === undefined ? {} : { cursor },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify(
      data.map((member) => {
        const projection = memberProjectionSchema.safeParse(member).data;
        return {
          id: member.id,
          email: member.email,
          name: member.name,
          role: member.orgRole,
          roleName: projection?.roleName,
          pending: member.pending,
          expired: member.expired,
          dateCreated: member.dateCreated,
          username: member.user?.username,
          teams: projection?.teams,
        };
      }),
    );
  },
});
