import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { FIGMA_TOOLS } from "./registry.ts";

export const FIGMA_RUNTIME = createDomainRuntime({
  domain: "figma",
  label: "Figma",
  service: "Figma",
  tools: FIGMA_TOOLS,
  configurationError: () => {
    const credentials = ["FIGMA_ACCESS_TOKEN", "FIGMA_TEAM_ID"] as const;
    const missing = credentials.find((key) => env[key] === undefined);
    if (missing === undefined) return Result.ok(undefined);
    return Result.err(
      new UpstreamError({ service: "Figma", status: 401, detail: `${missing} is not configured` }),
    );
  },
});
