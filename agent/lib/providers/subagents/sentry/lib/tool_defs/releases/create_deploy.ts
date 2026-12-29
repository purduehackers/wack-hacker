import type { CreateOrganizationReleaseDeployData } from "@sentry/api";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const create_deploy = defineTool({
  description:
    "Record a deploy for a Sentry release. Requires an environment name (e.g. 'production', 'staging').",
  access: { risk: "write" },
  input: z.strictObject({
    version: z.string().describe("Release version"),
    environment: z.string().describe("Environment name (e.g. 'production')"),
    date_started: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("ISO 8601 deploy start timestamp, e.g. 2024-05-01T18:30:00Z"),
    date_finished: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("ISO 8601 deploy finish timestamp, e.g. 2024-05-01T18:35:00Z"),
    name: z.string().optional().describe("Optional deploy name"),
  }),
  execute: async ({ version, environment, date_started, date_finished, name }) => {
    const body: NonNullable<CreateOrganizationReleaseDeployData["body"]> = { environment };
    if (date_started !== undefined) body.dateStarted = date_started;
    if (date_finished !== undefined) body.dateFinished = date_finished;
    if (name !== undefined) body.name = name;
    const result = await sentryCall(
      "createDeploy",
      sentry.createOrganizationReleaseDeploy({
        path: {
          organization_id_or_slug: sentryOrg(),
          version,
        },
        body,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
