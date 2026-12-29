import { Result } from "better-result";
import { Routes, type RESTPatchAPIGuildRoleJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { compact, discordResponse, discordRest, malformedDiscordResponse } from "../../client.ts";
import { hexColor, httpUrl, roleId } from "../../constants.ts";
import { imageDataUri } from "../../images.ts";
import { roleSchema, positionRole } from "../../roles.ts";

export const edit_role = defineTool({
  access: { risk: "destructive" },
  description:
    "Edit an existing role's settings including name, color, hoist, mentionable, icon, and unicode emoji.",
  input: z.strictObject({
    role_id: roleId,
    name: z.string().trim().min(1).max(100).optional(),
    color: hexColor.optional(),
    hoist: z.boolean().optional(),
    mentionable: z.boolean().optional(),
    position: z.int().min(1).optional(),
    icon: httpUrl.nullable().optional(),
    unicode_emoji: z.string().trim().min(1).max(32).nullable().optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    let icon = input.icon;
    if (icon !== undefined && icon !== null) {
      const image = await imageDataUri(icon);
      if (Result.isError(image)) return image;
      icon = image.value;
    }
    const role = discordResponse(
      roleSchema,
      await rest.patch(Routes.guildRole(DISCORD_GUILD_ID, input.role_id), {
        body: compact<RESTPatchAPIGuildRoleJSONBody>({
          name: input.name,
          color: input.color === undefined ? undefined : Number.parseInt(input.color.slice(1), 16),
          hoist: input.hoist,
          mentionable: input.mentionable,
          icon,
          unicode_emoji: input.unicode_emoji,
        }),
      }),
      "edit guild role",
    );
    if (Result.isError(role)) return role;
    if (role.value.id !== input.role_id)
      return Result.err(malformedDiscordResponse("edit guild role"));
    return positionRole(rest, role.value, input.position);
  },
});
