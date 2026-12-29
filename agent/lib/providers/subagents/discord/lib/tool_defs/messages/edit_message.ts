import { Result } from "better-result";
import { Routes, type RESTPatchAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId, messageId } from "../../constants.ts";
import { messageReceipt } from "../../messages.ts";

export const edit_message = defineTool({
  access: { risk: "destructive" },
  description:
    "Edit a message the bot sent. Only the bot's own messages can be edited. Replaces the content entirely.",
  input: z.strictObject({
    channel_id: channelId,
    message_id: messageId,
    content: z.string().min(1).max(2_000),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    return discordResponse(
      messageReceipt,
      await rest.patch(Routes.channelMessage(input.channel_id, input.message_id), {
        body: { content: input.content } satisfies RESTPatchAPIChannelMessageJSONBody,
      }),
      "edit channel message",
    ).map((message) => ({ id: message.id, content: message.content }));
  },
});
