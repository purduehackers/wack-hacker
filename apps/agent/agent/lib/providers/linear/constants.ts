import { UserRoleType } from "@linear/sdk";
export const INVITE_ROLE = {
  admin: UserRoleType.Admin,
  member: UserRoleType.User,
  guest: UserRoleType.Guest,
} satisfies Record<"admin" | "member" | "guest", UserRoleType>;
