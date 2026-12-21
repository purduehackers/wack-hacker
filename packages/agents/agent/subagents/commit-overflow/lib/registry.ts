/**
 * Every Commit Overflow tool and skill.
 *
 * Reads are always available. Saving and cards are skills so their longer
 * instructions load only when a conversation needs them. Both are public:
 * `save_post` and `unsave_post` authorize the requester against the post
 * itself, which a role floor could not express.
 */

import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import type { IntegrationSkillDefinition } from "../../../lib/policy/skill-catalog.ts";
import cardsDoc from "./skill_defs/cards.md" with { type: "text" };
import savingDoc from "./skill_defs/saving.md" with { type: "text" };
import { get_community_progress } from "./tool_defs/base/get_community_progress.ts";
import { get_project } from "./tool_defs/base/get_project.ts";
import { list_updates } from "./tool_defs/base/list_updates.ts";
import { render_project_card } from "./tool_defs/cards/render_project_card.ts";
import { save_post } from "./tool_defs/saving/save_post.ts";
import { unsave_post } from "./tool_defs/saving/unsave_post.ts";

export const COMMIT_OVERFLOW_TOOLS = {
  get_community_progress,
  get_project,
  list_updates,
  render_project_card,
  save_post,
  unsave_post,
} as const satisfies Record<string, DomainToolSpec>;

export type CommitOverflowToolName = keyof typeof COMMIT_OVERFLOW_TOOLS;

export const COMMIT_OVERFLOW_BASE_TOOL_NAMES = [
  "get_project",
  "get_community_progress",
  "list_updates",
] as const;

export const COMMIT_OVERFLOW_SKILLS = [
  {
    name: "saving",
    minRole: "public",
    doc: savingDoc,
    tools: ["save_post", "unsave_post"],
  },
  {
    name: "cards",
    minRole: "public",
    doc: cardsDoc,
    tools: ["render_project_card"],
  },
] as const satisfies readonly IntegrationSkillDefinition[];
