import { DISCORD_GUILD_ID, roleAtLeast, UserRole } from "@repo/shared/discord";
import { discordSnowflake } from "@repo/shared/formats";
import { Result } from "better-result";
import type { SessionAuthContext } from "eve/context";
import type { DynamicContext } from "eve/tools";

import { requirePrincipal } from "../policy/principal.ts";

/** Both discovery and workflow execution require the current guild member's Discord roles. */
export function canUseDurableWorkspace(current: SessionAuthContext | null | undefined): boolean {
  if (
    current?.authenticator !== "discord" ||
    current.principalType !== "user" ||
    current.attributes.guildId !== DISCORD_GUILD_ID ||
    !discordSnowflake.safeParse(current.principalId).success
  )
    return false;
  const caller = requirePrincipal(current);
  return Result.isOk(caller) && roleAtLeast(caller.value.role, UserRole.Organizer);
}

/** A public message steering an organizer's turn cannot introduce a workspace command. */
export function canDiscoverDurableWorkspace(auth: DynamicContext["session"]["auth"]): boolean {
  return (
    canUseDurableWorkspace(auth.current) && (auth.steeredBy ?? []).every(canUseDurableWorkspace)
  );
}
