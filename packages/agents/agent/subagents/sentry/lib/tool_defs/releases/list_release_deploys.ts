import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const list_release_deploys = defineTool({
  description: "List deploys for a Sentry release. Shows environment, dates, and deploy name.",
  access: { risk: "read" },
  input: z.strictObject({
    version: z.string().describe("Release version"),
  }),
  execute: async ({ version }) => {
    const result = await sentryCall(
      "listReleaseDeploys",
      sentry.listOrganizationReleaseDeploys({
        path: {
          organization_id_or_slug: sentryOrg(),
          version,
        },
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
