import type { UpdateProjectData } from "@sentry/api";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { sentry, sentryCall, sentryOrg } from "../../client.ts";

export const update_project = defineTool({
  description:
    "Update a Sentry project's name, slug, platform, default environment, or resolve age settings.",
  access: { risk: "write" },
  input: z.strictObject({
    project_slug: z.string().describe("Current project slug"),
    name: z.string().optional(),
    slug: z.string().optional(),
    platform: z.string().optional(),
    default_environment: z.string().optional(),
    resolve_age: z
      .int()
      .min(0)
      .optional()
      .describe("Hours after which unhandled issues auto-resolve (0 to disable)"),
  }),
  execute: async ({ project_slug, ...input }) => {
    const body: NonNullable<UpdateProjectData["body"]> = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.slug !== undefined) body.slug = input.slug;
    if (input.platform !== undefined) body.platform = input.platform;
    if (input.default_environment !== undefined)
      body.defaultEnvironment = input.default_environment;
    if (input.resolve_age !== undefined) body.resolveAge = input.resolve_age;
    const result = await sentryCall(
      "updateProject",
      sentry.updateProject({
        path: {
          organization_id_or_slug: sentryOrg(),
          project_id_or_slug: project_slug,
        },
        body,
      }),
    );
    return result.map((data) => JSON.stringify(data));
  },
});
