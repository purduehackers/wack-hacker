import type { UserRole } from "@repo/shared/discord";
import { roleAtLeast } from "@repo/shared/discord";
import { Result } from "@repo/shared/result";
import type { SessionAuthContext } from "eve/context";
import { defineSkill } from "eve/skills";

import { requirePrincipal } from "./principal.ts";

/** Each provider stores its instructions in a Markdown file that reviewers can read directly. */
export interface IntegrationSkillDefinition {
  readonly name: string;
  readonly minRole: UserRole;
  readonly tools: readonly string[];
  readonly doc: string;
}

/** Keep the description for discovery and omit editor metadata from the model's instructions. */
export function parseSkillDoc(doc: string) {
  const match = /^---\n([\s\S]*?)\n---\n?/u.exec(doc);
  const frontmatter = match?.[1];
  if (match === null || frontmatter === undefined) {
    return { description: "", markdown: doc.trim() };
  }
  const description = /^description:[ \t]*(.+)$/mu.exec(frontmatter)?.[1]?.trim() ?? "";
  return { description, markdown: doc.slice(match[0].length).trim() };
}

/** Dynamic skills must honor both the specialist's entry role and each skill's minimum role. */
export function resolveIntegrationSkills(
  current: SessionAuthContext | null | undefined,
  definitions: readonly IntegrationSkillDefinition[],
  entryRole: UserRole,
) {
  const principal = requirePrincipal(current);
  if (Result.isError(principal) || !roleAtLeast(principal.value.role, entryRole)) return {};

  return Object.fromEntries(
    definitions
      .filter((skill) => roleAtLeast(principal.value.role, skill.minRole))
      .map((skill) => {
        const { description, markdown } = parseSkillDoc(skill.doc);
        return [
          skill.name,
          defineSkill({ description, content: markdown, metadata: { minRole: skill.minRole } }),
        ];
      }),
  );
}
