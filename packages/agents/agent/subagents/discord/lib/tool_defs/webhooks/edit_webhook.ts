import { Result } from "better-result";
import { Routes, type RESTPatchAPIWebhookJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { channelId, discordSnowflakeSchema, httpUrl } from "../../constants.ts";
import { imageDataUri } from "../../images.ts";
import { webhookSchema, guildWebhook, summarizeWebhook } from "../../webhooks.ts";

export const edit_webhook = defineTool({
  access: { risk: "destructive" },
  description: "Edit a webhook's name, avatar, or move it to a different channel.",
  input: z.strictObject({
    webhook_id: discordSnowflakeSchema,
    name: z.string().trim().min(1).max(80).optional(),
    avatar: httpUrl.optional(),
    channel_id: channelId.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const webhook = await guildWebhook(rest, input.webhook_id);
    if (Result.isError(webhook)) return webhook;
    if (input.channel_id !== undefined) {
      const channel = await guildChannel(rest, input.channel_id);
      if (Result.isError(channel)) return channel;
    }
    const avatar =
      input.avatar === undefined ? Result.ok(undefined) : await imageDataUri(input.avatar);
    if (Result.isError(avatar)) return avatar;
    return discordResponse(
      webhookSchema,
      await rest.patch(Routes.webhook(input.webhook_id), {
        body: compact<RESTPatchAPIWebhookJSONBody>({
          name: input.name,
          avatar: avatar.value,
          channel_id: input.channel_id,
        }),
      }),
      "edit webhook",
    ).map(summarizeWebhook);
  },
});
