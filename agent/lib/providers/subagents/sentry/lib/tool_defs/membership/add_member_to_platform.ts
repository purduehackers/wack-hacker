import { Result } from "better-result";
import { z } from "zod";

import { wireNull } from "../../../../../../../../shared/core/json.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const add_member_to_platform = defineTool({
  description:
    "Invite a new member to the Sentry organization by email. Role defaults to 'member'; other roles include 'admin', 'manager', 'owner', 'billing'. Optionally assign to teams by slug. Never fabricate emails — confirm the exact address first.",
  access: { risk: "destructive", minRole: "admin" },
  input: z.strictObject({
    email: z.email().describe("Email to invite"),
    role: z
      .enum(["owner", "manager", "admin", "member", "billing"])
      .optional()
      .describe("Organization role (default: member)"),
    team_roles: z
      .array(
        z.strictObject({
          team_slug: z.string(),
          role: z.enum(["admin", "contributor"]).nullish(),
        }),
      )
      .optional()
      .describe("Per-team role assignments for this member"),
  }),
  execute: async ({ email, role, team_roles }) => {
    const result = await sentryCall(
      "addMember",
      sentry.addOrganizationMember({
        path: { organization_id_or_slug: sentryOrg() },
        body: {
          email,
          orgRole: role ?? "member",
          teamRoles: (team_roles ?? []).map((t) => ({
            teamSlug: t.team_slug,
            role: t.role ?? wireNull,
          })),
        },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify({
      id: data.id,
      email: data.email,
      role: data.orgRole,
      pending: data.pending,
    });
  },
});
