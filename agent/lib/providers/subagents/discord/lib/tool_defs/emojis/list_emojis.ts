import { Routes } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { emojiSchema, summarizeEmoji } from "../../emojis.ts";

export const list_emojis = defineTool({
  access: { risk: "read" },
  description:
    "List all custom emojis in the server. Returns emoji IDs, names, animation status, image URLs, and role restrictions.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      emojiSchema.array(),
      await rest.get(Routes.guildEmojis(DISCORD_GUILD_ID)),
      "list guild emojis",
    ).map((items) => items.map(summarizeEmoji));
  },
});
