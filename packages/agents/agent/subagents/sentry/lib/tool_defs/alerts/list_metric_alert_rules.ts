import { Result } from "better-result";
import { json, z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { metricAlertPath } from "../../alerts.ts";
import { sentryRequest, sentryResponse } from "../../client.ts";

const metricStatus = z.string().nullish();
const metricAlertRules = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    dateCreated: z.string(),
    aggregate: z.string(),
    query: z.string(),
    timeWindow: z.number(),
    // The legacy endpoint can omit status or send an unexpected value.
    status: json()
      .transform((status) => metricStatus.safeParse(status).data)
      .optional(),
    projects: z.array(z.string()).nullish(),
    environment: z.string().nullish(),
  }),
);

export const list_metric_alert_rules = defineTool({
  description:
    "List metric alert rules for the Sentry organization. Metric alerts trigger on aggregate data like error count or latency.",
  access: { risk: "read" },
  input: z.strictObject({}),
  execute: async () => {
    const result = await sentryRequest(metricAlertPath());
    if (Result.isError(result)) return result;
    const rules = sentryResponse(metricAlertRules, result.value);
    return Result.isError(rules) ? rules : JSON.stringify(rules.value);
  },
});
