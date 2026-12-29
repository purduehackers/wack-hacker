import { Result } from "better-result";
import { Routes, type RESTPostAPIGuildStickerFormDataBody } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { httpUrl } from "../../constants.ts";
import { stickerSchema, summarizeSticker } from "../../emojis.ts";
import { download } from "../../images.ts";

const STICKER_FILENAMES = {
  "application/json": "sticker.json",
  "image/gif": "sticker.gif",
  "image/apng": "sticker.png",
  "image/png": "sticker.png",
} as const;

export const create_sticker = defineTool({
  access: { risk: "write" },
  description:
    "Upload a new custom sticker. Formats: PNG, APNG, or Lottie JSON. Max 512KB, 320x320px recommended. Requires a name (2-30 chars), tag (autocomplete suggestion, 2-200 chars), and image URL.",
  input: z.strictObject({
    name: z.string().trim().min(2).max(30),
    description: z.union([z.literal(""), z.string().trim().min(2).max(100)]).default(""),
    tags: z.string().trim().min(2).max(200),
    url: httpUrl,
  }),
  execute: async (input) => {
    const rest = discordRest();
    const file = await download(input.url, 512 * 1_024, [
      "image/png",
      "image/apng",
      "image/gif",
      "application/json",
    ]);
    if (Result.isError(file)) return file;
    const sticker = discordResponse(
      stickerSchema,
      await rest.post(Routes.guildStickers(DISCORD_GUILD_ID), {
        body: compact<Omit<RESTPostAPIGuildStickerFormDataBody, "file">>({
          name: input.name,
          description: input.description,
          tags: input.tags,
        }),
        files: [
          {
            data: file.value.bytes,
            name: STICKER_FILENAMES[file.value.contentType],
            contentType: file.value.contentType,
          },
        ],
      }),
      "create guild sticker",
    );
    return sticker.map(summarizeSticker);
  },
});
