import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const create_project_key = defineTool({
  description: "Create a new client key (DSN) for a Sentry project. Returns the new DSN.",
  access: { risk: "write" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    name: z.string().describe("Human-readable label for the key"),
  }),
  execute: async ({ project_slug, name }) => {
    const result = await sentryCall(
      "createKey",
      sentry.createProjectKey({
        path: {
          organization_id_or_slug: sentryOrg(),
          project_id_or_slug: project_slug,
        },
        body: { name },
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
