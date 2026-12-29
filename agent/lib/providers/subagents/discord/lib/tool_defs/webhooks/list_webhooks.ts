import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId } from "../../constants.ts";
import { webhookSchema, summarizeWebhook } from "../../webhooks.ts";

export const list_webhooks = defineTool({
  access: { risk: "read" },
  description:
    "List webhooks in the server or a specific channel. Returns webhook IDs, names, channel IDs, and avatars; webhook tokens and URLs are never exposed.",
  input: z.strictObject({ channel_id: channelId.optional() }),
  execute: async (input) => {
    const rest = discordRest();
    if (input.channel_id !== undefined) {
      const channel = await guildChannel(rest, input.channel_id);
      if (Result.isError(channel)) return channel;
    }
    const path =
      input.channel_id === undefined
        ? Routes.guildWebhooks(DISCORD_GUILD_ID)
        : Routes.channelWebhooks(input.channel_id);
    return discordResponse(webhookSchema.array(), await rest.get(path), "list webhooks").map(
      (items) => items.map(summarizeWebhook),
    );
  },
});
