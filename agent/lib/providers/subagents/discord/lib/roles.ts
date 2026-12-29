import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes, type RESTPatchAPIGuildRolePositionsJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { discordSnowflakeSchema } from "./constants.ts";
import { discordResponse, malformedDiscordResponse } from "./response.ts";

export const roleSchema = z.object({
  id: discordSnowflakeSchema,
  name: z.string(),
  color: z.int(),
  position: z.int(),
  mentionable: z.boolean(),
  hoist: z.boolean(),
  managed: z.boolean(),
});

type Role = z.output<typeof roleSchema>;

/** Format the role color as a six-digit hex value. */
export function summarizeRole(role: Role) {
  return {
    id: role.id,
    name: role.name,
    color: `#${role.color.toString(16).padStart(6, "0")}`,
    position: role.position,
  };
}

/** Discord accepts positions separately and returns the full updated order. */
export async function positionRole(rest: REST, role: Role, position: number | undefined) {
  if (position === undefined) return Result.ok(summarizeRole(role));
  const updated = discordResponse(
    z.array(roleSchema),
    await rest.patch(Routes.guildRoles(DISCORD_GUILD_ID), {
      body: [{ id: role.id, position }] satisfies RESTPatchAPIGuildRolePositionsJSONBody,
    }),
    "modify guild role positions",
  );
  if (Result.isError(updated)) return updated;
  const positioned = updated.value.find((candidate) => candidate.id === role.id);
  return positioned === undefined
    ? Result.err(malformedDiscordResponse("modify guild role positions target role"))
    : Result.ok(summarizeRole(positioned));
}
