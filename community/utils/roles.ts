/**
 * Discord provides raw role IDs or a cached guild member with a role manager.
 * Read roles from each interaction because a different member can answer a follow-up.
 */

import type { Interaction, Message } from "discord.js";

import { UserRole, roleFromMemberRoles } from "../../shared/core/discord/index.ts";

type WithMember = Pick<Interaction, "member"> | Pick<Message, "member">;

function memberRoleIds(source: WithMember): readonly string[] {
  const { member } = source;
  // Absent for a DM, or when Discord could not resolve the member.
  if (!member) return [];

  const { roles } = member;
  if (Array.isArray(roles)) return roles;
  return [...roles.cache.keys()];
}

/** The caller's access tier. Resolves to `public` whenever roles are unknown. */
export function roleOf(source: WithMember): UserRole {
  return roleFromMemberRoles(memberRoleIds(source));
}
