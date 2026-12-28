import { messageOf, RateLimited, Transient, UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { DISCORD_TOOLS } from "./registry.ts";

export const DISCORD_RUNTIME = createDomainRuntime({
  domain: "discord",
  label: "Discord",
  service: "Discord",
  tools: DISCORD_TOOLS,
  configurationError: () =>
    env.DISCORD_BOT_TOKEN === undefined
      ? Result.err(
          new UpstreamError({
            service: "Discord",
            status: 401,
            detail: "DISCORD_BOT_TOKEN is not configured",
          }),
        )
      : Result.ok(),
  mapFailure: (cause, operation) => {
    if (
      cause instanceof RateLimited ||
      cause instanceof Transient ||
      cause instanceof UpstreamError
    ) {
      return cause;
    }
    return new UpstreamError({
      service: "Discord",
      status: 502,
      detail: `${operation}: ${messageOf(cause)}`,
    });
  },
});
