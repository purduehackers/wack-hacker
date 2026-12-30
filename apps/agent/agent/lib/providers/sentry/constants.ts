import { json, z } from "zod";

import { env as runtimeEnv } from "../env.ts";

/** Only the dedicated API token can read events and issues. */
export const env = {
  SENTRY_API_TOKEN: runtimeEnv.SENTRY_API_TOKEN ?? "",
  SENTRY_ORG: runtimeEnv.SENTRY_ORG ?? "",
};

/** Optional organization fields can vary with role and token scope. */
export const memberProjectionSchema = z.looseObject({
  roleName: z.string().nullish(),
  teams: z.array(json()).nullish(),
});
