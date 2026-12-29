import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { issueAlertPath, issueAlertResponse } from "../../alerts.ts";
import { sentryRequest, sentryResponse } from "../../client.ts";
import { sentryNumericId } from "../../constants.ts";

export const get_alert_rule = defineTool({
  description: "Get full details for a Sentry issue alert rule, including conditions and actions.",
  access: { risk: "read" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    rule_id: sentryNumericId.describe("Alert rule ID"),
  }),
  execute: async ({ project_slug, rule_id }) => {
    const result = await sentryRequest(issueAlertPath(project_slug, rule_id));
    if (Result.isError(result)) return result;
    const rule = sentryResponse(issueAlertResponse, result.value);
    return Result.isError(rule) ? rule : JSON.stringify(rule.value);
  },
});
