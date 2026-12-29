import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../lib/schema.ts";
import { issueAlertActionMatch, issueAlertPath, issueAlertResponse } from "./alerts.ts";
import { sentryRequest, sentryResponse } from "./client.ts";
import { sentryNumericId } from "./constants.ts";

const issueAlertRule = z.object({
  name: z.string(),
  conditions: z.array(toolJsonObject),
  actions: z.array(toolJsonObject),
  actionMatch: issueAlertActionMatch,
  frequency: z.number(),
  environment: z.string().nullish(),
});

export const update_alert_rule = defineTool({
  description:
    "Legacy project-scoped rules only. For Sentry notification workflows use Sentry MCP. Update an existing Sentry issue alert rule.",
  access: { risk: "write" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    rule_id: sentryNumericId.describe("Alert rule ID"),
    name: z.string().optional(),
    conditions: z.array(toolJsonObject).optional(),
    actions: z.array(toolJsonObject).optional(),
    action_match: issueAlertActionMatch.optional(),
    frequency: z.int().min(1).optional(),
    environment: z.string().optional(),
  }),
  execute: async ({ project_slug, rule_id, ...input }) => {
    // Sentry requires all rule fields on PUT, even for a partial edit.
    const path = issueAlertPath(project_slug, rule_id);
    const current = await sentryRequest(path);
    if (Result.isError(current)) return current;
    const existing = sentryResponse(issueAlertRule, current.value);
    if (Result.isError(existing)) return existing;
    const rule = existing.value;
    const body = {
      name: input.name ?? rule.name,
      conditions: input.conditions ?? rule.conditions,
      actions: input.actions ?? rule.actions,
      actionMatch: input.action_match ?? rule.actionMatch,
      frequency: input.frequency ?? rule.frequency,
    };
    const environment = input.environment ?? rule.environment ?? undefined;
    const result = await sentryRequest(path, {
      method: "PUT",
      body: environment === undefined ? body : { ...body, environment },
    });
    if (Result.isError(result)) return result;
    const updated = sentryResponse(issueAlertResponse, result.value);
    return Result.isError(updated) ? updated : JSON.stringify(updated.value);
  },
});
