import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { VERCEL_SKILLS } from "../lib/registry.ts";
import { VERCEL_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    VERCEL_SKILLS,
    VERCEL_RUNTIME.subagentDescriptor.minRole,
  ),
);
