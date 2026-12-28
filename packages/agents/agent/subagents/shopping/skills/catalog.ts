import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { SHOPPING_SKILLS } from "../lib/registry.ts";
import { SHOPPING_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    SHOPPING_SKILLS,
    SHOPPING_RUNTIME.subagentDescriptor.minRole,
  ),
);
