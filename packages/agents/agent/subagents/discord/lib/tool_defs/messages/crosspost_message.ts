import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId, messageId } from "../../constants.ts";
import { messageReceipt } from "../../messages.ts";

export const crosspost_message = defineTool({
  access: { risk: "destructive" },
  description:
    "Publish (crosspost) a message in an announcement channel so it's sent to following channels.",
  input: z.strictObject({ channel_id: channelId, message_id: messageId }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    return discordResponse(
      messageReceipt,
      await rest.post(Routes.channelMessageCrosspost(input.channel_id, input.message_id)),
      "crosspost channel message",
    ).map((message) => ({ id: message.id, crossposted: true }));
  },
});
