/** @fileoverview Skills carry the same operating instructions as the specialist. Content-only skills need no sandbox. */
import type { SessionAuthContext } from "eve/context";
import { defineDynamic, defineSkill, type SkillDefinition } from "eve/skills";

import { INTEGRATION_DOMAINS } from "../lib/catalog/domains.ts";
import { qualifiedName, qualifyReferences } from "../lib/catalog/names.ts";

/** Re-evaluate skill visibility on every delivery, including continuations with a different caller. */
export function integrationSkills(current: SessionAuthContext | null | undefined) {
  const catalog = new Map<string, SkillDefinition>();
  for (const domain of INTEGRATION_DOMAINS) {
    if (!domain.discoverable(current)) continue;
    const visible = domain.visibleSkills(current);
    const procedures = Object.keys(visible);
    const tools = Object.keys(domain.tools);
    const describe = (markdown: string) =>
      qualifyReferences(markdown, domain.name, tools, procedures);
    const context = [
      `# ${domain.name} procedures`,
      `Stay in the root conversation. Use eve__search to find ${domain.name}__ operations and eve__tool to run them. Check the schema first.`,
      describe(domain.instructions),
    ].join("\n\n");
    catalog.set(
      qualifiedName(domain.name, "overview"),
      defineSkill({
        deferred: true,
        description: `Start ${domain.name} work with provider rules and available procedures.`,
        content: [
          context,
          ...procedures.map((name) => `- ${qualifiedName(domain.name, name)}`),
        ].join("\n"),
      }),
    );
    for (const [name, skill] of Object.entries(visible)) {
      catalog.set(
        qualifiedName(domain.name, name),
        defineSkill({
          ...skill,
          deferred: true,
          content: [context, describe(skill.content)].join("\n\n"),
        }),
      );
    }
  }
  return Object.fromEntries(catalog);
}

export default defineDynamic((ctx) => {
  if (ctx.session.parent) return {};
  return integrationSkills(ctx.session.auth.current);
});
