import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../lib/schema.ts";
import { issueAlertActionMatch, issueAlertPath, issueAlertResponse } from "./alerts.ts";
import { sentryRequest, sentryResponse } from "./client.ts";

export const create_alert_rule = defineTool({
  description:
    "Legacy project-scoped rules only. For Sentry notification workflows use Sentry MCP. Create a new Sentry issue alert rule. Requires project slug, name, conditions, actions, and frequency.",
  access: { risk: "write" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    name: z.string().describe("Alert rule name"),
    conditions: z
      .array(toolJsonObject)
      .describe("Array of condition objects (e.g. new issue, event frequency)"),
    actions: z.array(toolJsonObject).describe("Array of action objects (e.g. send notification)"),
    action_match: issueAlertActionMatch
      .optional()
      .describe("How conditions are combined (default: 'all')"),
    frequency: z.int().min(1).optional().describe("Minimum minutes between alerts (default: 30)"),
    environment: z.string().optional().describe("Environment filter"),
  }),
  execute: async ({
    project_slug,
    name,
    conditions,
    actions,
    action_match,
    frequency,
    environment,
  }) => {
    const body = {
      name,
      conditions,
      actions,
      actionMatch: action_match ?? "all",
      frequency: frequency ?? 30,
    };
    const result = await sentryRequest(issueAlertPath(project_slug), {
      method: "POST",
      body: environment === undefined ? body : { ...body, environment },
    });
    if (Result.isError(result)) return result;
    const rule = sentryResponse(issueAlertResponse, result.value);
    return Result.isError(rule) ? rule : JSON.stringify(rule.value);
  },
});
