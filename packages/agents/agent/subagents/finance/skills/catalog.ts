import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { FINANCE_SKILLS } from "../lib/registry.ts";
import { FINANCE_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    FINANCE_SKILLS,
    FINANCE_RUNTIME.subagentDescriptor.minRole,
  ),
);
