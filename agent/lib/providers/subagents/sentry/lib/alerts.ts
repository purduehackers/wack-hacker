/**
 * @fileoverview Issue and metric rules use different legacy Sentry endpoints.
 * The generated SDK no longer includes either set of operations.
 */
import { z } from "zod";

import { sentryOrg } from "./client.ts";

export const issueAlertActionMatch = z.enum(["all", "any", "none"]);
export const issueAlertResponse = z.looseObject({ id: z.string().nullable(), name: z.string() });

/** Keep decimal rule IDs as strings to avoid rounding them in a number conversion. */
export function issueAlertPath(projectSlug: string, ruleId?: string): string {
  const rules = `/projects/${encodeURIComponent(sentryOrg())}/${encodeURIComponent(projectSlug)}/rules/`;
  return ruleId === undefined ? rules : `${rules}${ruleId}/`;
}

/** Metric alert rules belong to the organization. */
export function metricAlertPath(ruleId?: string): string {
  const rules = `/organizations/${encodeURIComponent(sentryOrg())}/alert-rules/`;
  return ruleId === undefined ? rules : `${rules}${ruleId}/`;
}
