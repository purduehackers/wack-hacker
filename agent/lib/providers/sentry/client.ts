import { createSentryClient } from "@sentry/api";

import { env } from "./constants.ts";
export { sentryCall } from "./responses.ts";
export const sentry = createSentryClient({
  baseUrl: "https://sentry.io",
  headers: { Authorization: `Bearer ${env.SENTRY_API_TOKEN}` },
  parseAs: "json",
});

/** Resolve the organization from configuration so tools cannot switch tenants. */
export function sentryOrg(): string {
  return env.SENTRY_ORG;
}
