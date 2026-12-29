import { createSentryClient } from "@sentry/api";
import { Result } from "better-result";
import { json } from "zod";

/**
 * @fileoverview Sentry operations share credentials, error handling and wire formats.
 * Some endpoints lack generated operations and use the same SDK transport directly.
 */
import type { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { env } from "./constants.ts";
import { sentryCall, sentryResponse, sentryProjectIdentifier } from "./responses.ts";

export { sentryCall, sentryResponse };

/** The Sentry API accepts repeated keys for filters and fields. */
type QueryValue = string | number | boolean | Date;
type SentryQuery = Readonly<Record<string, QueryValue | readonly QueryValue[] | undefined>>;

export const sentry = createSentryClient({
  baseUrl: "https://sentry.io",
  headers: { Authorization: `Bearer ${env.SENTRY_API_TOKEN}` },
  parseAs: "json",
});

/** Resolve the organization from configuration so tools cannot switch tenants. */
export function sentryOrg(): string {
  return env.SENTRY_ORG;
}

/** Escape a value for use in Sentry search query `field:"value"` syntax. */
export function escapeQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Use the SDK transport for endpoints outside its generated methods. */
export async function sentryRequest(
  path: string,
  {
    method = "GET",
    query = {},
    body,
  }: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: SentryQuery;
    body?: unknown;
  } = {},
) {
  const result = await sentryCall(
    method,
    sentry.client.request({
      method,
      url: path,
      query,
      body,
      signal: AbortSignal.timeout(15_000),
    }),
  );
  return result.andThen((payload) => sentryResponse(json(), payload));
}

/** Return the complete response for read tools without a custom projection. */
export async function sentryGet(path: string, query: SentryQuery) {
  const result = await sentryRequest(path, { query });
  return result.map((data) => JSON.stringify(data));
}

/** Sentry accepts extra fields on bulk issue and monitor updates. */
export async function sentryPut(path: string, query: SentryQuery, body: unknown) {
  const result = await sentryRequest(path, { method: "PUT", query, body });
  return result.map((data) => JSON.stringify(data));
}

/** Resolve a project slug to the numeric identifier required by query endpoints. */
export async function sentryProjectId(projectSlug: string): Promise<Result<number, UpstreamError>> {
  const project = await sentryCall(
    "resolveProjectId",
    sentry.getProject({
      path: { organization_id_or_slug: sentryOrg(), project_id_or_slug: projectSlug },
    }),
  );
  return project.andThen(sentryProjectIdentifier);
}
