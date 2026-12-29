import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel, channelSchema } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId } from "../../constants.ts";

export const delete_channel = defineTool({
  access: { risk: "destructive" },
  description:
    "Delete a channel from the server. This is irreversible and will permanently remove the channel and all its messages.",
  input: z.strictObject({ channel_id: channelId }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    return discordResponse(
      channelSchema,
      await rest.delete(Routes.channel(input.channel_id)),
      "delete channel",
    ).map((deleted) => ({ success: true, deleted: deleted.name ?? input.channel_id }));
  },
});
