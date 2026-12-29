import { Result } from "better-result";
import { Routes, type RESTPostAPIGuildRoleJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { hexColor, httpUrl } from "../../constants.ts";
import { imageDataUri } from "../../images.ts";
import { roleSchema, positionRole } from "../../roles.ts";

export const create_role = defineTool({
  access: { risk: "write" },
  description:
    "Create a new role in the server. You can set the name, color, whether it is hoisted (displayed separately in the sidebar), mentionable, and an icon or unicode emoji.",
  input: z.strictObject({
    name: z.string().trim().min(1).max(100),
    color: hexColor.optional(),
    hoist: z.boolean().optional(),
    mentionable: z.boolean().optional(),
    position: z.int().min(1).optional(),
    icon: httpUrl.optional(),
    unicode_emoji: z.string().trim().min(1).max(32).optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    let icon = input.icon;
    if (icon !== undefined) {
      const image = await imageDataUri(icon);
      if (Result.isError(image)) return image;
      icon = image.value;
    }
    const role = discordResponse(
      roleSchema,
      await rest.post(Routes.guildRoles(DISCORD_GUILD_ID), {
        body: compact<RESTPostAPIGuildRoleJSONBody>({
          name: input.name,
          color: input.color === undefined ? undefined : Number.parseInt(input.color.slice(1), 16),
          hoist: input.hoist,
          mentionable: input.mentionable,
          icon,
          unicode_emoji: input.unicode_emoji,
        }),
      }),
      "create guild role",
    );
    if (Result.isError(role)) return role;
    return positionRole(rest, role.value, input.position);
  },
});
