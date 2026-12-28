import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { LINEAR_TOOLS } from "./registry.ts";

export const LINEAR_RUNTIME = createDomainRuntime({
  domain: "linear",
  label: "Linear",
  service: "Linear",
  tools: LINEAR_TOOLS,
  configurationError: () =>
    env.LINEAR_API_KEY === undefined
      ? Result.err(
          new UpstreamError({
            service: "Linear",
            status: 401,
            detail: "LINEAR_API_KEY is not configured",
          }),
        )
      : Result.ok(),
});
