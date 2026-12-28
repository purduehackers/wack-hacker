import type { ListOrganizationEventsData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";
import { perPageField } from "../../constants.ts";

export const list_spans = defineTool({
  description:
    "Query span-level data for deeper performance analysis. Useful for finding slow database queries, HTTP calls, or specific operations.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    fields: z
      .array(z.string())
      .optional()
      .describe(
        "Fields to query (e.g. ['span.op', 'span.description', 'avg(span.duration)', 'count()'])",
      ),
    query: z
      .string()
      .optional()
      .describe("Filter query (e.g. 'span.op:db span.description:*users*')"),
    sort: z.string().optional().describe("Sort field"),
    per_page: perPageField,
    stat_period: z.string().optional().describe("Time range (e.g. '24h', '7d')"),
  }),
  execute: async ({ project_slug, fields, query, sort, per_page, stat_period }) => {
    const project = await sentryProjectId(project_slug);
    if (Result.isError(project)) return Result.err(project.error);
    const projectId = project.value;
    const defaultFields = ["span.op", "span.description", "avg(span.duration)", "count()"];
    const params: NonNullable<ListOrganizationEventsData["query"]> = {
      dataset: "spans",
      field: fields ?? defaultFields,
      project: [projectId],
      statsPeriod: stat_period ?? "24h",
    };
    if (query !== undefined) params.query = query;
    if (sort !== undefined) params.sort = sort;
    if (per_page !== undefined) params.per_page = per_page;
    const result = await sentryCall(
      "listSpans",
      sentry.listOrganizationEvents({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
