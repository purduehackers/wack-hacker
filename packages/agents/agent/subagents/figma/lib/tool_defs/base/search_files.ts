import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { figma } from "../../client.ts";
import { projects, summarizeFile, projectFiles } from "../../responses.ts";

export const search_files = defineTool({
  description:
    "Search for files by name across all team projects. Fetches all projects and their files, then filters by query. May be slow for large teams.",
  access: { risk: "read" },
  input: z.strictObject({
    query: z.string().describe("Search query to match against file names (case-insensitive)"),
    limit: z.int().min(1).max(50).default(10).describe("Max results to return"),
  }),
  execute: async ({ query, limit }) => {
    const team = await figma.request("GET", `/v1/teams/${figma.teamId}/projects`, projects);
    if (Result.isError(team)) return Result.err(team.error);
    const { projects: teamProjects } = team.value;
    const lowerQuery = query.toLowerCase();
    const matches: ReturnType<typeof summarizeFile>[] = [];
    const concurrency = 5;
    for (let i = 0; i < teamProjects.length && matches.length < limit; i += concurrency) {
      const batch = teamProjects.slice(i, i + concurrency);
      const responses = await Promise.all(
        batch.map(async (project) => {
          const result = await figma.request(
            "GET",
            `/v1/projects/${project.id}/files`,
            projectFiles,
          );
          return result.map(({ files }) => ({ projectName: project.name, files }));
        }),
      );
      for (const result of responses) {
        if (Result.isError(result)) return Result.err(result.error);
        const { projectName, files } = result.value;
        for (const file of files) {
          if (matches.length >= limit) break;
          if (file.name.toLowerCase().includes(lowerQuery)) {
            matches.push(summarizeFile(file, projectName));
          }
        }
      }
    }
    return Result.ok(matches);
  },
});
