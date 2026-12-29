import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const list_release_commits = defineTool({
  description: "List commits associated with a Sentry release.",
  access: { risk: "read" },
  input: z.strictObject({
    version: z.string().describe("Release version"),
  }),
  execute: async ({ version }) => {
    const result = await sentryCall(
      "listReleaseCommits",
      sentry.listOrganizationReleaseCommits({
        path: {
          organization_id_or_slug: sentryOrg(),
          version,
        },
      }),
    );
    if (Result.isError(result)) return Result.err(result.error);
    const data = result.value;
    return JSON.stringify(
      data.map((commit) => ({
        id: commit.id,
        message: commit.message,
        dateCreated: commit.dateCreated,
        author: commit.author,
        repository: commit.repository?.name,
      })),
    );
  },
});
