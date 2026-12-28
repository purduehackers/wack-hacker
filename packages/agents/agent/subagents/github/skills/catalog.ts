import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { GITHUB_SKILLS } from "../lib/registry.ts";
import { GITHUB_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    GITHUB_SKILLS,
    GITHUB_RUNTIME.subagentDescriptor.minRole,
  ),
);
