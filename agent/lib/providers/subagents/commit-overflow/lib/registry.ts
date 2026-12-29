/** @fileoverview Deferred commit-overflow operations for the Eve agent. */
import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import { get_community_progress } from "./tool_defs/base/get_community_progress.ts";
import { get_project } from "./tool_defs/base/get_project.ts";
import { list_updates } from "./tool_defs/base/list_updates.ts";
import { show_project_card } from "./tool_defs/cards/show_project_card.ts";
import { save_post } from "./tool_defs/saving/save_post.ts";
import { unsave_post } from "./tool_defs/saving/unsave_post.ts";

export const COMMIT_OVERFLOW_TOOLS = {
  get_community_progress,
  get_project,
  list_updates,
  save_post,
  show_project_card,
  unsave_post,
} as const satisfies Record<string, DomainToolSpec>;
