import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import {
  projectProviderOutput,
  redactProviderSecrets,
  redactProviderText,
} from "../../../lib/policy/provider-redaction.ts";
import { env } from "./constants.ts";
import { SENTRY_TOOLS } from "./registry.ts";

export const SENTRY_RUNTIME = createDomainRuntime({
  domain: "sentry",
  label: "Sentry",
  service: "Sentry",
  tools: SENTRY_TOOLS,
  configurationError: () =>
    env.SENTRY_API_TOKEN === "" || env.SENTRY_ORG === ""
      ? Result.err(
          new UpstreamError({
            service: "Sentry",
            status: 401,
            detail: "Sentry integration is not configured",
          }),
        )
      : Result.ok(),
  projectAuditInput: redactProviderSecrets,
  projectOutput: projectProviderOutput,
  sanitizeErrorText: redactProviderText,
});
