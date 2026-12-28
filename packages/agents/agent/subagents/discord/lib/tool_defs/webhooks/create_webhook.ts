import { Result } from "better-result";
import { Routes, type RESTPostAPIChannelWebhookJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { compact, discordResponse, discordRest } from "../../client.ts";
import { channelId, httpUrl } from "../../constants.ts";
import { imageDataUri } from "../../images.ts";
import { webhookSchema, summarizeWebhook } from "../../webhooks.ts";

export const create_webhook = defineTool({
  access: { risk: "destructive" },
  description:
    "Create a webhook in a channel. Returns its non-secret ID, name, and channel; the webhook token and URL are never exposed.",
  input: z.strictObject({
    channel_id: channelId,
    name: z.string().trim().min(1).max(80),
    avatar: httpUrl.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    const avatar =
      input.avatar === undefined ? Result.ok(undefined) : await imageDataUri(input.avatar);
    if (Result.isError(avatar)) return avatar;
    return discordResponse(
      webhookSchema,
      await rest.post(Routes.channelWebhooks(input.channel_id), {
        body: compact<RESTPostAPIChannelWebhookJSONBody>({
          name: input.name,
          avatar: avatar.value,
        }),
      }),
      "create channel webhook",
    ).map(summarizeWebhook);
  },
});
