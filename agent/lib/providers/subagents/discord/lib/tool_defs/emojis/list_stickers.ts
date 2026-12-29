import { Routes } from "discord-api-types/v10";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { empty } from "../../constants.ts";
import { stickerSchema, summarizeSticker } from "../../emojis.ts";

export const list_stickers = defineTool({
  access: { risk: "read" },
  description:
    "List all custom stickers in the Discord server. Returns each sticker's ID, name, description, tags, and URL.",
  input: empty,
  execute: async () => {
    const rest = discordRest();
    return discordResponse(
      stickerSchema.array(),
      await rest.get(Routes.guildStickers(DISCORD_GUILD_ID)),
      "list guild stickers",
    ).map((items) => items.map(summarizeSticker));
  },
});
