import type { ListOrganizationEventsTimeseriesData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";

export const get_log_stats = defineTool({
  description:
    "Get log volume over time, optionally grouped by severity level. Useful for spotting log spikes.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    query: z.string().optional().describe("Filter query"),
    y_axis: z
      .string()
      .optional()
      .describe("Metric to plot (e.g. 'count()'). Defaults to 'count()'."),
    stat_period: z
      .string()
      .optional()
      .describe("Time range (e.g. '24h', '7d'). Defaults to '24h'."),
  }),
  execute: async ({ project_slug, query, y_axis, stat_period }) => {
    const project = await sentryProjectId(project_slug);
    if (Result.isError(project)) return Result.err(project.error);
    const projectId = project.value;
    const params: NonNullable<ListOrganizationEventsTimeseriesData["query"]> = {
      dataset: "logs",
      project: [projectId],
      statsPeriod: stat_period ?? "24h",
      yAxis: [y_axis ?? "count()"],
    };
    if (query !== undefined) params.query = query;
    const result = await sentryCall(
      "getLogStats",
      sentry.listOrganizationEventsTimeseries({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
