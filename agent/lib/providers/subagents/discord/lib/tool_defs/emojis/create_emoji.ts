import { Result } from "better-result";
import { Routes, type RESTPostAPIGuildEmojiJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { emojiName, httpUrl, roleId } from "../../constants.ts";
import { emojiSchema, summarizeEmoji } from "../../emojis.ts";
import { imageDataUri } from "../../images.ts";

export const create_emoji = defineTool({
  access: { risk: "write" },
  description:
    "Create a custom emoji from an image URL. The image must be PNG, JPG, or GIF and under 256KB. You can restrict usage to specific roles.",
  input: z.strictObject({
    name: emojiName,
    url: httpUrl,
    roles: z.array(roleId).max(100).optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const image = await imageDataUri(input.url);
    if (Result.isError(image)) return image;
    const created = discordResponse(
      emojiSchema,
      await rest.post(Routes.guildEmojis(DISCORD_GUILD_ID), {
        body: compact<RESTPostAPIGuildEmojiJSONBody>({
          name: input.name,
          image: image.value,
          roles: input.roles,
        }),
      }),
      "create guild emoji",
    );
    return created.map(summarizeEmoji);
  },
});
