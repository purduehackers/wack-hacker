import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { CMS_TOOLS } from "./registry.ts";

export const CMS_RUNTIME = createDomainRuntime({
  domain: "cms",
  label: "CMS",
  service: "Payload CMS",
  tools: CMS_TOOLS,
  configurationError: () =>
    env.PAYLOAD_CMS_API_KEY === undefined
      ? Result.err(
          new UpstreamError({
            service: "Payload CMS",
            status: 401,
            detail: "PAYLOAD_CMS_API_KEY is not configured",
          }),
        )
      : Result.ok(),
});
