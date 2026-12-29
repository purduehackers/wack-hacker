import type { ListOrganizationReplaysData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";
import { perPageField } from "../../constants.ts";

const replayProjectionSchema = z.looseObject({ title: z.string().nullish() });

export const list_replays = defineTool({
  description:
    "List session replays for the organization. Returns replay ID, duration, error count, URLs visited, user info, and browser/OS.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().optional().describe("Filter by project slug"),
    query: z
      .string()
      .optional()
      .describe("Search query (e.g. 'user.email:alice@example.com', 'count_errors:>0')"),
    sort: z
      .enum(["started_at", "-started_at", "duration", "-duration", "count_errors", "-count_errors"])
      .optional(),
    per_page: perPageField,
    stat_period: z.string().optional().describe("Time range (e.g. '24h', '7d'). Defaults to '7d'."),
  }),
  execute: async ({ project_slug, query, sort, per_page, stat_period }) => {
    const params: NonNullable<ListOrganizationReplaysData["query"]> = {
      statsPeriod: stat_period ?? "7d",
    };
    if (project_slug !== undefined) params.projectSlug = [project_slug];
    if (per_page !== undefined) params.per_page = per_page;
    if (query !== undefined) params.query = query;
    if (sort !== undefined) params.sort = sort;
    const result = await sentryCall(
      "listReplays",
      sentry.listOrganizationReplays({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value.data;
    return JSON.stringify(
      data.map((replay) => ({
        id: replay.id,
        title: replayProjectionSchema.safeParse(replay).data?.title,
        duration: replay.duration,
        countErrors: replay.count_errors,
        startedAt: replay.started_at,
        finishedAt: replay.finished_at,
        urls: replay.urls?.slice(0, 10),
        user: replay.user,
        browser: replay.browser,
        os: replay.os,
        activity: replay.activity,
      })),
    );
  },
});
