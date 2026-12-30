/** @fileoverview Resolve member roles on each request. Unknown roles imply public access. */

import { DISCORD_IDS } from "./constants.ts";

export const UserRole = {
  Public: "public",
  Organizer: "organizer",
  Admin: "admin",
} as const;

export type UserRole = (typeof UserRole)[keyof typeof UserRole];

const ROLE_LEVEL = {
  [UserRole.Public]: 0,
  [UserRole.Organizer]: 1,
  [UserRole.Admin]: 2,
} satisfies Record<UserRole, number>;

/** Higher tiers include every capability of the lower tiers. */
export function roleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return ROLE_LEVEL[role] >= ROLE_LEVEL[minimum];
}

/**
 * Highest tier implied by a member's role IDs. Checked most-privileged first so
 * an admin who also holds the organizer role resolves to `admin`.
 */
export function roleFromMemberRoles(memberRoles?: readonly string[]): UserRole {
  if (memberRoles === undefined) return UserRole.Public;
  if (memberRoles.includes(DISCORD_IDS.roles.ADMIN)) return UserRole.Admin;
  if (memberRoles.includes(DISCORD_IDS.roles.ORGANIZER)) return UserRole.Organizer;
  return UserRole.Public;
}
