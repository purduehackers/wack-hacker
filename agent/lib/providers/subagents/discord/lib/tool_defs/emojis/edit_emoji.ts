import { Routes, type RESTPatchAPIGuildEmojiJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema, emojiName, roleId } from "../../constants.ts";
import { emojiSchema, summarizeEmoji } from "../../emojis.ts";

export const edit_emoji = defineTool({
  access: { risk: "write" },
  description:
    "Edit a custom emoji's name or role restrictions. Pass an empty roles array to make the emoji available to everyone.",
  input: z.strictObject({
    emoji_id: discordSnowflakeSchema,
    name: emojiName.optional(),
    roles: z.array(roleId).max(100).optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    return discordResponse(
      emojiSchema,
      await rest.patch(Routes.guildEmoji(DISCORD_GUILD_ID, input.emoji_id), {
        body: compact<RESTPatchAPIGuildEmojiJSONBody>({ name: input.name, roles: input.roles }),
      }),
      "edit guild emoji",
    ).map(summarizeEmoji);
  },
});
