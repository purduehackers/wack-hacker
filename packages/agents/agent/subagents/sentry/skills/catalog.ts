import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { SENTRY_SKILLS } from "../lib/registry.ts";
import { SENTRY_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    SENTRY_SKILLS,
    SENTRY_RUNTIME.subagentDescriptor.minRole,
  ),
);
