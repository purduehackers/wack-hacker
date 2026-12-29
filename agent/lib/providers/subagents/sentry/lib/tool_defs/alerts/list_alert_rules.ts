import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { issueAlertPath } from "../../alerts.ts";
import { sentryRequest, sentryResponse } from "../../client.ts";

const issueAlertRules = z.array(
  z.object({
    id: z.string().nullable(),
    name: z.string(),
    dateCreated: z.string(),
    actionMatch: z.string(),
    frequency: z.number(),
    environment: z.string().nullish(),
    status: z.string(),
    conditions: z.array(toolJsonObject),
    actions: z.array(toolJsonObject),
  }),
);

export const list_alert_rules = defineTool({
  description: "List issue alert rules for a Sentry project.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
  }),
  execute: async ({ project_slug }) => {
    const result = await sentryRequest(issueAlertPath(project_slug));
    if (Result.isError(result)) return result;
    const rules = sentryResponse(issueAlertRules, result.value);
    if (Result.isError(rules)) return rules;
    return JSON.stringify(
      rules.value.map(({ conditions, actions, ...rule }) => ({
        ...rule,
        conditionCount: conditions.length,
        actionCount: actions.length,
      })),
    );
  },
});
