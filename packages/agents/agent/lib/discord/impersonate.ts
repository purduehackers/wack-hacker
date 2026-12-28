/** Local and preview tests need actual guild roles to exercise access checks. */

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { Unauthenticated } from "@repo/shared/errors";
import { discordSnowflake } from "@repo/shared/formats";
import type { Principal } from "@repo/shared/wire";
import { Result } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import { env } from "../../env.ts";
import { authFor } from "./auth.ts";

const guildMemberSchema = z.looseObject({
  roles: z.array(discordSnowflake),
  nick: z.string().nullish(),
  user: z.looseObject({
    id: discordSnowflake,
    username: z.string(),
    global_name: z.string().nullish(),
  }),
});

async function readGuildMember(
  userId: string,
  token: string,
): Promise<Result<Principal, Unauthenticated>> {
  const response = await Result.tryPromise({
    try: () =>
      fetch(`https://discord.com/api/v10/guilds/${DISCORD_GUILD_ID}/members/${userId}`, {
        headers: { Authorization: `Bot ${token}` },
        signal: AbortSignal.timeout(10_000),
      }),
    catch: () => new Unauthenticated({ reason: `Could not read Discord member ${userId}` }),
  });
  if (Result.isError(response)) return Result.err(response.error);
  if (!response.value.ok) {
    return Result.err(
      new Unauthenticated({
        reason: `Discord returned ${response.value.status} reading member ${userId}`,
      }),
    );
  }
  const body = await Result.tryPromise({
    try: () => response.value.json(),
    catch: () => new Unauthenticated({ reason: "Discord returned invalid JSON" }),
  });
  if (Result.isError(body)) return Result.err(body.error);
  const parsed = guildMemberSchema.safeParse(body.value);
  if (!parsed.success || parsed.data.user.id !== userId) {
    return Result.err(new Unauthenticated({ reason: `Could not verify Discord member ${userId}` }));
  }
  const member = parsed.data;
  return Result.ok({
    userId: member.user.id,
    username: member.user.username,
    nickname: member.nick ?? member.user.global_name ?? member.user.username,
    memberRoles: member.roles,
  });
}

/** Only an unset identity permits Eve to use its default caller. */
export async function impersonatedAuth(): Promise<
  Result<SessionAuthContext | undefined, Unauthenticated>
> {
  const userId = process.env["DISCORD_IMPERSONATE_USER_ID"];
  if (userId === undefined || userId === "") return Result.ok(undefined);
  if (process.env["VERCEL_ENV"] === "production") {
    return Result.err(
      new Unauthenticated({
        reason: "Production deployments cannot use DISCORD_IMPERSONATE_USER_ID",
      }),
    );
  }
  if (!discordSnowflake.safeParse(userId).success) {
    return Result.err(new Unauthenticated({ reason: "Invalid DISCORD_IMPERSONATE_USER_ID" }));
  }
  const token = env.DISCORD_BOT_TOKEN;
  if (token === undefined) {
    return Result.err(
      new Unauthenticated({
        reason: "DISCORD_IMPERSONATE_USER_ID needs DISCORD_BOT_TOKEN to read the member",
      }),
    );
  }

  const principal = await readGuildMember(userId, token);
  if (Result.isError(principal)) return Result.err(principal.error);
  console.info(
    JSON.stringify({
      event: "discord.impersonated",
      userId: principal.value.userId,
      username: principal.value.username,
      roles: principal.value.memberRoles.length,
    }),
  );
  // Omit dispatch details so test output stays out of Discord.
  return Result.ok(authFor(principal.value, { channelId: "", source: "chat" }));
}
