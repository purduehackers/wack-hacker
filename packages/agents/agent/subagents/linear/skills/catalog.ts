import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { LINEAR_SKILLS } from "../lib/registry.ts";
import { LINEAR_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    LINEAR_SKILLS,
    LINEAR_RUNTIME.subagentDescriptor.minRole,
  ),
);
