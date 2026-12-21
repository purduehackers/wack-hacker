import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import type { ToolContext } from "eve/tools";

import { env } from "../../../env.ts";
import { findUser } from "../../../lib/commit-overflow/avatar.ts";
import { discordRest } from "../../discord/lib/client.ts";
import { requesterOf } from "./discord.ts";

/** What every Commit Overflow tool needs: who is asking, and the clients to answer them. */
export function toolContext(ctx: ToolContext, timeoutMs = 20_000) {
  const requester = requesterOf(ctx);
  const redis = getRedis({ url: env.REDIS_URL });
  return {
    requester,
    rest: discordRest(),
    redis,
    signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(timeoutMs)]),
    optedOut: (id: string) => isOptedOut(redis, id),
  };
}
export type CommitContext = ReturnType<typeof toolContext>;
export type RequestedContext = CommitContext & {
  readonly requester: NonNullable<CommitContext["requester"]>;
};

export const inDiscord = (c: CommitContext): c is RequestedContext => c.requester !== undefined;

export const NOT_IN_DISCORD = {
  ok: false,
  error: "Commit Overflow tools only work in the Purdue Hackers Discord server.",
} as const;

export const UNKNOWN_MEMBER = {
  ok: false,
  error:
    "Commit Overflow information unavailable. Use an active Purdue Hackers member's mention, ID or exact username.",
} as const;

/** The requester, or one exact member. Opted-out members are treated as unknown. */
export async function resolveMember(member: string | undefined, c: RequestedContext) {
  const user = await findUser(member, {
    rest: c.rest,
    requesterId: c.requester.id,
    signal: c.signal,
  });
  if (!user || (await c.optedOut(user.id))) return undefined;
  return user;
}
