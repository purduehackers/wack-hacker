import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { DISCORD_SKILLS } from "../lib/registry.ts";
import { DISCORD_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    DISCORD_SKILLS,
    DISCORD_RUNTIME.subagentDescriptor.minRole,
  ),
);
