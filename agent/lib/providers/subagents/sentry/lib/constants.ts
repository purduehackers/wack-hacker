import { json, z } from "zod";

import { env as runtimeEnv } from "../../../env.ts";

/** Only the dedicated API token can read events and issues. */
export const env = {
  SENTRY_API_TOKEN: runtimeEnv.SENTRY_API_TOKEN ?? "",
  SENTRY_ORG: runtimeEnv.SENTRY_ORG ?? "",
};

export const perPageField = z.int().min(1).max(100).optional().describe("Page size (default 50)");

/** Sentry sends issue, rule and alert IDs as decimal strings. */
export const sentryNumericId = z.stringFormat("sentry-numeric-id", /^\d+$/u);

/** Optional organization fields can vary with role and token scope. */
export const memberProjectionSchema = z.looseObject({
  roleName: z.string().nullish(),
  teams: z.array(json()).nullish(),
});
