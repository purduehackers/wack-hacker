import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../lib/policy/domain-tools.ts";
import { issueAlertPath } from "./alerts.ts";
import { sentryRequest } from "./client.ts";
import { sentryNumericId } from "./constants.ts";

export const delete_alert_rule = defineTool({
  description:
    "Legacy project-scoped rules only. For Sentry notification workflows use Sentry MCP. Permanently delete a Sentry issue alert rule. This action cannot be undone.",
  access: { risk: "destructive", minRole: "admin" },
  input: z.strictObject({
    project_slug: z.string().describe("Project slug"),
    rule_id: sentryNumericId.describe("Alert rule ID"),
  }),
  execute: async ({ project_slug, rule_id }) => {
    const result = await sentryRequest(issueAlertPath(project_slug, rule_id), { method: "DELETE" });
    return Result.isError(result) ? result : JSON.stringify({ deleted: true });
  },
});
