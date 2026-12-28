import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { COMMIT_OVERFLOW_SKILLS } from "../lib/registry.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    COMMIT_OVERFLOW_SKILLS,
    COMMIT_OVERFLOW_RUNTIME.subagentDescriptor.minRole,
  ),
);
