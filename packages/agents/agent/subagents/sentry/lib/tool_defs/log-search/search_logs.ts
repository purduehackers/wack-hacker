import type { ListOrganizationEventsData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";
import { perPageField } from "../../constants.ts";

export const search_logs = defineTool({
  description:
    "Search structured log entries across Sentry projects. Supports filtering by log level, message content, and tags.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    query: z.string().optional().describe("Search query (e.g. 'level:error', 'message:*timeout*')"),
    fields: z
      .array(z.string())
      .optional()
      .describe("Fields to return (e.g. ['message', 'level', 'timestamp', 'trace_id'])"),
    sort: z.string().optional().describe("Sort field (e.g. '-timestamp')"),
    per_page: perPageField,
    stat_period: z
      .string()
      .optional()
      .describe("Time range (e.g. '1h', '24h', '7d'). Defaults to '24h'."),
  }),
  execute: async ({ project_slug, fields, query, sort, per_page, stat_period }) => {
    const project = await sentryProjectId(project_slug);
    if (Result.isError(project)) return Result.err(project.error);
    const projectId = project.value;
    const defaultFields = ["message", "severity_text", "timestamp", "trace_id"];
    const params: NonNullable<ListOrganizationEventsData["query"]> = {
      dataset: "logs",
      field: fields ?? defaultFields,
      project: [projectId],
      statsPeriod: stat_period ?? "24h",
      sort: sort ?? "-timestamp",
    };
    if (query !== undefined) params.query = query;
    if (per_page !== undefined) params.per_page = per_page;
    const result = await sentryCall(
      "searchLogs",
      sentry.listOrganizationEvents({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
