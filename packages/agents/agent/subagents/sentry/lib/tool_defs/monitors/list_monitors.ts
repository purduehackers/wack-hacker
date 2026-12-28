import type { ListOrganizationMonitorsData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";

const monitorProjectionSchema = z.looseObject({
  lastCheckIn: z.string().nullish(),
  nextCheckIn: z.string().nullish(),
});

export const list_monitors = defineTool({
  description:
    "List cron monitors (scheduled jobs) in the Sentry organization. Returns name, status, schedule, and last/next check-in times.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().optional().describe("Filter by project slug"),
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  execute: async ({ project_slug, cursor }) => {
    const params: NonNullable<ListOrganizationMonitorsData["query"]> = {};
    if (cursor !== undefined) params.cursor = cursor;
    if (project_slug !== undefined) {
      const project = await sentryProjectId(project_slug);
      if (Result.isError(project)) return Result.err(project.error);
      params.project = [project.value];
    }
    const result = await sentryCall(
      "listMonitors",
      sentry.listOrganizationMonitors({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify(
      data.map((monitor) => {
        const projection = monitorProjectionSchema.safeParse(monitor).data;
        return {
          id: monitor.id,
          slug: monitor.slug,
          name: monitor.name,
          status: monitor.status,
          schedule: monitor.config.schedule,
          scheduleType: monitor.config.schedule_type,
          timezone: monitor.config.timezone,
          project: monitor.project.slug,
          lastCheckIn: projection?.lastCheckIn,
          nextCheckIn: projection?.nextCheckIn,
        };
      }),
    );
  },
});
