import { Result } from "better-result";
import { Routes, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId } from "../../constants.ts";
import { messageReceipt } from "../../messages.ts";

export const send_message = defineTool({
  access: { risk: "destructive" },
  description:
    "Send a message to a channel. Supports Discord markdown formatting. Returns the sent message's ID, channel ID, and content.",
  input: z.strictObject({
    channel_id: channelId,
    content: z.string().min(1).max(2_000),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    return discordResponse(
      messageReceipt,
      await rest.post(Routes.channelMessages(input.channel_id), {
        body: { content: input.content } satisfies RESTPostAPIChannelMessageJSONBody,
      }),
      "send channel message",
    ).map((message) => ({
      id: message.id,
      channelId: message.channel_id,
      content: message.content,
    }));
  },
});
