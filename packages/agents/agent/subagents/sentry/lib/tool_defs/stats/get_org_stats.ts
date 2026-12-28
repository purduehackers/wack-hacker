import type { ListOrganizationStatsV2Data } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";

export const get_org_stats = defineTool({
  description:
    "Get organization-level usage statistics — events received, dropped, filtered, and more. Useful for understanding Sentry quota usage and event volume.",
  access: { risk: "read" },
  input: z.strictObject({
    group: z
      .enum(["outcome", "category", "reason", "project"])
      .optional()
      .describe("Group results by this dimension. Defaults to 'outcome'."),
    field: z
      .enum(["sum(quantity)", "sum(times_seen)"])
      .optional()
      .describe("Aggregation field. Defaults to 'sum(quantity)'."),
    stat_period: z
      .string()
      .optional()
      .describe("Time range (e.g. '24h', '7d', '30d'). Defaults to '24h'."),
    interval: z
      .string()
      .optional()
      .describe("Time bucket interval (e.g. '1h', '1d'). Defaults to '1h'."),
    project_slug: z.string().optional().describe("Filter to a specific project slug"),
  }),
  execute: async ({ group, field, stat_period, interval, project_slug }) => {
    const params: NonNullable<ListOrganizationStatsV2Data["query"]> = {
      groupBy: [group ?? "outcome"],
      field: field ?? "sum(quantity)",
      statsPeriod: stat_period ?? "24h",
      interval: interval ?? "1h",
    };
    if (project_slug !== undefined) {
      const project = await sentryProjectId(project_slug);
      if (Result.isError(project)) return Result.err(project.error);
      params.project = [project.value];
    }
    const result = await sentryCall(
      "getOrgStats",
      sentry.listOrganizationStatsV2({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
