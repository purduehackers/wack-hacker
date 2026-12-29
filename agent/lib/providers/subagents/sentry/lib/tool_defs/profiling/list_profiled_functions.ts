import type { ListOrganizationEventsData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { escapeQuery, sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";
import { perPageField } from "../../constants.ts";

export const list_profiled_functions = defineTool({
  description:
    "List the slowest profiled functions. Shows function name, package, self-time, and total-time. Useful for finding CPU-heavy code.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    transaction: z.string().optional().describe("Filter by transaction name"),
    sort: z
      .enum(["p75()", "p95()", "p99()", "count()", "avg()"])
      .optional()
      .describe("Sort by aggregation. Defaults to 'p75()'."),
    per_page: perPageField,
    stat_period: z
      .string()
      .optional()
      .describe("Time range (e.g. '24h', '7d'). Defaults to '24h'."),
  }),
  execute: async ({ project_slug, transaction, sort, per_page, stat_period }) => {
    const project = await sentryProjectId(project_slug);
    if (Result.isError(project)) return Result.err(project.error);
    const defaultFields = ["function", "package", "p75()", "p95()", "count()", "sum()"];
    const params: NonNullable<ListOrganizationEventsData["query"]> = {
      dataset: "profile_functions",
      field: defaultFields,
      project: [project.value],
      statsPeriod: stat_period ?? "24h",
      sort: sort ? `-${sort}` : "-p75()",
    };
    if (transaction !== undefined) params.query = `transaction:"${escapeQuery(transaction)}"`;
    if (per_page !== undefined) params.per_page = per_page;
    const result = await sentryCall(
      "listProfiledFunctions",
      sentry.listOrganizationEvents({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
