import type { UpdateOrganizationIssueData } from "@sentry/api";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";
import { sentryNumericId } from "../../constants.ts";

export const update_issue = defineTool({
  description:
    "Update a Sentry issue — resolve, ignore, assign, set priority, or bookmark. Use status 'resolved', 'ignored', or 'unresolved'.",
  access: { risk: "write" },
  input: z.strictObject({
    issue_id: sentryNumericId.describe("Sentry issue ID (numeric)"),
    status: z.enum(["resolved", "unresolved", "ignored"]).optional().describe("New issue status"),
    assigned_to: z
      .string()
      .optional()
      .describe("Assign to user ('username'), team ('team:slug'), or '' to unassign"),
    has_seen: z.boolean().optional().describe("Mark as seen/unseen"),
    is_bookmarked: z.boolean().optional().describe("Bookmark/unbookmark"),
    priority: z.enum(["high", "medium", "low"]).optional(),
    status_details: z
      .strictObject({
        inNextRelease: z.boolean().exactOptional(),
        inRelease: z.string().exactOptional(),
        inCommit: z.strictObject({ commit: z.string(), repository: z.string() }).exactOptional(),
        ignoreDuration: z.int().exactOptional(),
        ignoreCount: z.int().exactOptional(),
        ignoreWindow: z.int().exactOptional(),
        ignoreUserCount: z.int().exactOptional(),
        ignoreUserWindow: z.int().exactOptional(),
      })
      .optional()
      .describe(
        "Status details (e.g. { inNextRelease: true } for resolve, { ignoreDuration: 30 } for ignore)",
      ),
    substatus: z
      .enum(["archived_until_escalating", "archived_until_condition_met", "archived_forever"])
      .optional()
      .describe("Substatus for ignored issues"),
  }),
  execute: async ({ issue_id, ...input }) => {
    const body: NonNullable<UpdateOrganizationIssueData["body"]> = {};
    if (input.status !== undefined) body.status = input.status;
    if (input.assigned_to !== undefined) body.assignedTo = input.assigned_to;
    if (input.has_seen !== undefined) body.hasSeen = input.has_seen;
    if (input.is_bookmarked !== undefined) body.isBookmarked = input.is_bookmarked;
    if (input.priority !== undefined) body.priority = input.priority;
    if (input.status_details !== undefined) body.statusDetails = input.status_details;
    if (input.substatus !== undefined) body.substatus = input.substatus;
    const result = await sentryCall(
      "updateIssue",
      sentry.updateOrganizationIssue({
        path: {
          organization_id_or_slug: sentryOrg(),
          issue_id,
        },
        body,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
