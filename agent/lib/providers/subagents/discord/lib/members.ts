import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { httpStatusOf, messageOf, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";
import { discordResponse, malformedDiscordResponse } from "./client.ts";
import { discordSnowflakeSchema } from "./constants.ts";

export const userNameSchema = z.object({
  id: discordSnowflakeSchema,
  username: z.string().min(1),
  global_name: z.string().nullish(),
});

const avatar = z.string().min(1).nullish();
export const memberSchema = z.object({
  user: userNameSchema.extend({ avatar, bot: z.boolean().optional() }),
  roles: z.array(discordSnowflakeSchema),
  nick: z.string().nullish(),
  joined_at: z.string().nullish(),
  premium_since: z.string().nullish(),
  avatar,
});

type Member = z.output<typeof memberSchema>;

/** Both lookup tools distinguish a missing member from a failed Discord request. */
export async function guildMember(rest: REST, id: string): Promise<Result<Member, UpstreamError>> {
  const response = await Result.tryPromise({
    try: () => rest.get(Routes.guildMember(DISCORD_GUILD_ID, id)),
    catch: (cause) =>
      new UpstreamError({
        service: "Discord",
        status: httpStatusOf(cause) ?? 502,
        detail: messageOf(cause),
      }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  const member = discordResponse(memberSchema, response.value, "get guild member");
  if (Result.isOk(member) && member.value.user.id !== id) {
    return Result.err(malformedDiscordResponse("get guild member"));
  }
  return member;
}

/** Search and direct lookup expose the same member identity and server roles. */
export function summarizeMember(member: Member) {
  const { user } = member;
  return {
    id: user.id,
    username: user.username,
    displayName: user.global_name ?? user.username,
    nickname: member.nick ?? wireNull,
    roles: member.roles,
    joinedAt: member.joined_at ?? wireNull,
    isBot: user.bot ?? false,
  };
}
