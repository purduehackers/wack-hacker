import type { ListOrganizationReleasesData } from "@sentry/api";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg, sentryProjectId } from "../../client.ts";

export const list_releases = defineTool({
  description:
    "List releases for the Sentry organization. Returns version, date, commit count, new groups, and projects.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().optional().describe("Filter by project slug"),
    query: z.string().optional().describe("Filter by version string"),
    cursor: z.string().optional().describe("Pagination cursor"),
  }),
  execute: async ({ project_slug, query, cursor }) => {
    const params: NonNullable<ListOrganizationReleasesData["query"]> = {};
    if (query !== undefined) params.query = query;
    if (cursor !== undefined) params.cursor = cursor;
    if (project_slug !== undefined) {
      const project = await sentryProjectId(project_slug);
      if (Result.isError(project)) return Result.err(project.error);
      params.project = [project.value];
    }
    const result = await sentryCall(
      "listReleases",
      sentry.listOrganizationReleases({
        path: { organization_id_or_slug: sentryOrg() },
        query: params,
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify(
      data.map((r) => ({
        version: r.version,
        shortVersion: r.shortVersion,
        dateCreated: r.dateCreated,
        dateReleased: r.dateReleased,
        newGroups: r.newGroups,
        commitCount: r.commitCount,
        projects: r.projects?.map((p) => p.slug),
        lastDeploy: r.lastDeploy,
      })),
    );
  },
});
