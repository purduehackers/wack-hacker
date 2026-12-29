import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";
import { sentryNumericId } from "../../constants.ts";

export const get_issue = defineTool({
  description:
    "Get full details for a Sentry issue by its numeric ID. Returns title, metadata, status, assignee, tags, first/last seen, and activity.",
  access: { risk: "read" },
  input: z.strictObject({
    issue_id: sentryNumericId.describe("Sentry issue ID (numeric)"),
  }),
  execute: async ({ issue_id }) => {
    const result = await sentryCall(
      "getIssue",
      sentry.getOrganizationIssue({
        path: {
          organization_id_or_slug: sentryOrg(),
          issue_id,
        },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const d = result.value;
    return JSON.stringify({
      id: d.id,
      shortId: d.shortId,
      title: d.title,
      culprit: d.culprit,
      status: d.status,
      level: d.level,
      count: d.count,
      userCount: d.userCount,
      firstSeen: d.firstSeen,
      lastSeen: d.lastSeen,
      permalink: d.permalink,
      assignedTo: d.assignedTo,
      project: d.project?.slug,
      metadata: d.metadata,
      type: d.type,
      priority: d.priority,
    });
  },
});
