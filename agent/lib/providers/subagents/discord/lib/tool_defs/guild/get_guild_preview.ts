import { Routes } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { guildPreviewSchema } from "../../guild.ts";

export const get_guild_preview = defineTool({
  access: { risk: "read" },
  description:
    "Get public preview info for the Discord server — approximate member count, online count, description, features, and splash image.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      guildPreviewSchema,
      await rest.get(Routes.guildPreview(DISCORD_GUILD_ID)),
      "get guild preview",
    ).map((preview) => ({
      id: preview.id,
      name: preview.name,
      description: preview.description,
      memberCount: preview.approximate_member_count,
      onlineCount: preview.approximate_presence_count,
      features: preview.features,
    }));
  },
});
