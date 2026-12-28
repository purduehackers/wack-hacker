import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { CLOUDFLARE_SKILLS } from "../lib/registry.ts";
import { CLOUDFLARE_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    CLOUDFLARE_SKILLS,
    CLOUDFLARE_RUNTIME.subagentDescriptor.minRole,
  ),
);
