import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { metricAlertPath } from "../../alerts.ts";
import { sentryRequest, sentryResponse } from "../../client.ts";
import { sentryNumericId } from "../../constants.ts";

export const get_metric_alert_rule = defineTool({
  description:
    "Get full details for a Sentry metric alert rule, including triggers and thresholds.",
  access: { risk: "read" },
  input: z.strictObject({
    alert_rule_id: sentryNumericId.describe("Metric alert rule ID"),
  }),
  execute: async ({ alert_rule_id }) => {
    const result = await sentryRequest(metricAlertPath(alert_rule_id));
    if (Result.isError(result)) return result;
    const rule = sentryResponse(z.looseObject({ id: z.string(), name: z.string() }), result.value);
    return Result.isError(rule) ? rule : JSON.stringify(rule.value);
  },
});
