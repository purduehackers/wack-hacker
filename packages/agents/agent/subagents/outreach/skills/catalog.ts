import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { OUTREACH_SKILLS } from "../lib/registry.ts";
import { OUTREACH_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    OUTREACH_SKILLS,
    OUTREACH_RUNTIME.subagentDescriptor.minRole,
  ),
);
