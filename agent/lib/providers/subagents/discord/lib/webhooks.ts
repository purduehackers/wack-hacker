import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";
import { discordResponse } from "./client.ts";
import { discordSnowflakeSchema } from "./constants.ts";
import { snowflakeCreatedAt } from "./response.ts";

export const webhookSchema = z.object({
  id: discordSnowflakeSchema,
  guild_id: discordSnowflakeSchema.nullish(),
  channel_id: discordSnowflakeSchema.nullable(),
  name: z.string().nullable(),
  avatar: z.string().nullable(),
});

/** Check the guild before a write to Discord's global webhook route. */
export async function guildWebhook(rest: REST, id: string) {
  const webhook = discordResponse(webhookSchema, await rest.get(Routes.webhook(id)), "get webhook");
  if (Result.isError(webhook)) return webhook;
  if (webhook.value.guild_id !== DISCORD_GUILD_ID || webhook.value.id !== id) {
    return Result.err(
      new UpstreamError({
        service: "Discord",
        status: 403,
        detail: "webhook is outside the managed guild",
      }),
    );
  }
  return webhook;
}

/** Keep the webhook token and execution URL out of tool output. */
export function summarizeWebhook(webhook: z.output<typeof webhookSchema>) {
  return {
    id: webhook.id,
    name: webhook.name,
    channelId: webhook.channel_id,
    avatar: webhook.avatar
      ? `https://cdn.discordapp.com/avatars/${webhook.id}/${webhook.avatar}.png`
      : wireNull,
    createdAt: snowflakeCreatedAt(webhook.id),
  };
}
