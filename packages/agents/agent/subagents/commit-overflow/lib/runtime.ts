import { UserRole } from "@repo/shared/discord";

import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { COMMIT_OVERFLOW_TOOLS } from "./registry.ts";

export const COMMIT_OVERFLOW_RUNTIME = createDomainRuntime({
  domain: "commit-overflow",
  label: "Commit Overflow",
  service: "Commit Overflow",
  tools: COMMIT_OVERFLOW_TOOLS,
  // Commit Overflow is for every member. Each write checks for itself that the
  // requester owns the post or is an organizer, so the specialist is public.
  subagentMinRole: UserRole.Public,
  credentials: {
    COMMIT_OVERFLOW_SECRET: env.COMMIT_OVERFLOW_SECRET,
    DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
    ARTIFACT_READ_WRITE_TOKEN: env.ARTIFACT_READ_WRITE_TOKEN,
    CHART_ATTACHMENTS_ENABLED: env.CHART_ATTACHMENTS_ENABLED ? "true" : undefined,
  },
});
