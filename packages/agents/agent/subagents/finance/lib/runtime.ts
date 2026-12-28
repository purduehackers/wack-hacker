import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { FINANCE_TOOLS } from "./registry.ts";

export const FINANCE_RUNTIME = createDomainRuntime({
  domain: "finance",
  label: "Finance",
  service: "Finance",
  tools: FINANCE_TOOLS,
  configurationError: () =>
    env.HCB_ORG_SLUG === undefined
      ? Result.err(
          new UpstreamError({
            service: "Hack Club Bank",
            status: 401,
            detail: "HCB_ORG_SLUG is not configured",
          }),
        )
      : Result.ok(),
});
