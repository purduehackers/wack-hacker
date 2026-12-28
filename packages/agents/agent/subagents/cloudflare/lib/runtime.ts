import { UpstreamError } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { CLOUDFLARE_TOOLS } from "./registry.ts";

export const CLOUDFLARE_RUNTIME = createDomainRuntime({
  domain: "cloudflare",
  label: "Cloudflare",
  service: "Cloudflare",
  tools: CLOUDFLARE_TOOLS,
  configurationError: () => {
    const required = {
      CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    };
    for (const [key, value] of Object.entries(required)) {
      if (value === undefined) {
        return Result.err(
          new UpstreamError({
            service: "Cloudflare",
            status: 401,
            detail: `${key} is not configured`,
          }),
        );
      }
    }
    return Result.ok();
  },
});
