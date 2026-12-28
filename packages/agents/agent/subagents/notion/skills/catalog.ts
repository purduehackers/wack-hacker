import { defineDynamic } from "eve/skills";

import { resolveIntegrationSkills } from "../../../lib/policy/skill-catalog.ts";
import { NOTION_SKILLS } from "../lib/registry.ts";
import { NOTION_RUNTIME } from "../lib/runtime.ts";

export default defineDynamic((ctx) =>
  resolveIntegrationSkills(
    ctx.session.auth.current,
    NOTION_SKILLS,
    NOTION_RUNTIME.subagentDescriptor.minRole,
  ),
);
