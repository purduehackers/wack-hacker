import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { BUFFER_SKILLS } from "../lib/registry.ts";
import { BUFFER_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    BUFFER_SKILLS,
    BUFFER_RUNTIME.subagentDescriptor.minRole,
  ),
);
