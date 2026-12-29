import { Result } from "better-result";
import { Routes, type RESTPostAPIChannelInviteJSONBody } from "discord-api-types/v10";
import { z } from "zod";

import { wireNull } from "../../../../../../shared/core/json.ts";
import { guildChannel } from "./channels.ts";
import { compact, discordResponse, discordRest, malformedDiscordResponse } from "./client.ts";
import { discordSnowflakeSchema } from "./constants.ts";

export const inviteCode = z
  .stringFormat("discord-invite-code", /^[A-Za-z0-9_-]+$/u)
  .min(2)
  .max(100);
const inviteDetails = z.object({
  code: inviteCode,
  max_age: z.int().nonnegative(),
  max_uses: z.int().nonnegative(),
  expires_at: z.string().nullish(),
});
const channel = z.object({ id: discordSnowflakeSchema });
const receipt = inviteDetails.extend({
  channel: channel.nullish(),
  temporary: z.boolean().optional(),
});
export const guildInvites = z.array(
  inviteDetails.extend({
    channel: channel.extend({ name: z.string().nullable() }).nullable(),
    inviter: z.object({ id: discordSnowflakeSchema, username: z.string().min(1) }).optional(),
    uses: z.int().nonnegative(),
    temporary: z.boolean(),
  }),
);

/** Preserve unlimited uses and permanent invites when Discord returns zero. */
export function summarizeInvite(invite: z.output<typeof inviteDetails>) {
  return {
    code: invite.code,
    maxAge: invite.max_age,
    maxUses: invite.max_uses,
    expiresAt: invite.expires_at ?? wireNull,
  };
}

/** Check server membership before either tool creates an invite for the channel. */
export async function postGuildInvite(
  channelId: string,
  body: RESTPostAPIChannelInviteJSONBody,
  reason: string | undefined,
) {
  const rest = discordRest();
  const scoped = await guildChannel(rest, channelId);
  if (Result.isError(scoped)) return scoped;
  const invite = discordResponse(
    receipt,
    await rest.post(Routes.channelInvites(channelId), { body: compact(body), reason }),
    "create channel invite",
  );
  if (Result.isError(invite)) return invite;
  const receivedChannel = invite.value.channel?.id;
  if (receivedChannel !== undefined && receivedChannel !== channelId) {
    return Result.err(malformedDiscordResponse("create channel invite"));
  }
  return Result.ok({
    link: { ...summarizeInvite(invite.value), url: `https://discord.gg/${invite.value.code}` },
    temporary: invite.value.temporary,
  });
}
