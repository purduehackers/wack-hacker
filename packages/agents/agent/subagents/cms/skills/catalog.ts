import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { CMS_SKILLS } from "../lib/registry.ts";
import { CMS_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    CMS_SKILLS,
    CMS_RUNTIME.subagentDescriptor.minRole,
  ),
);
