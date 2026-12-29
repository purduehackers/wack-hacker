import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const get_release = defineTool({
  description: "Get full details for a Sentry release by version string.",
  access: { risk: "read" },
  input: z.strictObject({
    version: z.string().describe("Release version (e.g. '1.0.0' or a commit SHA)"),
  }),
  execute: async ({ version }) => {
    const result = await sentryCall(
      "getRelease",
      sentry.getOrganizationRelease({
        path: {
          organization_id_or_slug: sentryOrg(),
          version,
        },
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
