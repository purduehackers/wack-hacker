import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import {
  projectProviderOutput,
  redactProviderSecrets,
  redactProviderText,
} from "../../../lib/policy/provider-redaction.ts";
import { GITHUB_TOOLS } from "./registry.ts";

export const GITHUB_RUNTIME = createDomainRuntime({
  domain: "github",
  label: "GitHub",
  service: "GitHub",
  tools: GITHUB_TOOLS,
  configurationError: () =>
    env.GITHUB_APP_ID === undefined ||
    env.GITHUB_APP_PRIVATE_KEY === undefined ||
    env.GITHUB_APP_INSTALLATION_ID === undefined ||
    env.GITHUB_ORG === undefined
      ? Result.err(
          new UpstreamError({
            service: "GitHub",
            status: 401,
            detail: "GitHub integration is not configured",
          }),
        )
      : Result.ok(),
  projectAuditInput: redactProviderSecrets,
  projectOutput: projectProviderOutput,
  sanitizeErrorText: redactProviderText,
});
