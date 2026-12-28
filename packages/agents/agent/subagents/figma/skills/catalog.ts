import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { FIGMA_SKILLS } from "../lib/registry.ts";
import { FIGMA_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    FIGMA_SKILLS,
    FIGMA_RUNTIME.subagentDescriptor.minRole,
  ),
);
