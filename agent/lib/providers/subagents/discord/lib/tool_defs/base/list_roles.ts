import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { roleSchema, summarizeRole } from "../../roles.ts";

export const list_roles = defineTool({
  access: { risk: "read" },
  description:
    "List all roles in the Discord server with their colors, positions, and whether they are hoisted or mentionable. Use this to find role IDs before assigning or managing roles.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      z.array(roleSchema),
      await rest.get(Routes.guildRoles(DISCORD_GUILD_ID)),
      "list guild roles",
    ).map((roles) =>
      roles
        .toSorted((left, right) => right.position - left.position)
        .map((role) => ({
          ...summarizeRole(role),
          mentionable: role.mentionable,
          hoist: role.hoist,
          managed: role.managed,
          isEveryone: role.id === DISCORD_GUILD_ID,
        })),
    );
  },
});
