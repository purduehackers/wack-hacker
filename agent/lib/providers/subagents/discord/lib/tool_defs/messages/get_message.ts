import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId, messageId } from "../../constants.ts";
import { messageSchema, summarizeMessage } from "../../messages.ts";

export const get_message = defineTool({
  access: { risk: "read" },
  description:
    "Get a single message by channel ID and message ID. Returns the message content, author, timestamps, attachments, embeds, and pin status.",
  input: z.strictObject({ channel_id: channelId, message_id: messageId }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    return discordResponse(
      messageSchema,
      await rest.get(Routes.channelMessage(input.channel_id, input.message_id)),
      "get channel message",
    ).map(summarizeMessage);
  },
});
