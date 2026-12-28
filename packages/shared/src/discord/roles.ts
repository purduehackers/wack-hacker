/**
 * Map a member's Discord roles to the access tier that controls agent tools
 * and skills. Members with missing or unrecognized roles get public access.
 *
 * Resolve the sender's roles on each turn. For scheduled tasks, check the
 * creator's current roles at run time so a role change takes effect immediately.
 */

import { z } from "zod";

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

const userRoleSchema = z.enum(UserRole);

/** Check a snapshot or wire value against the current access tiers. */
export function isUserRole(value: unknown): value is UserRole {
  return userRoleSchema.safeParse(value).success;
}
