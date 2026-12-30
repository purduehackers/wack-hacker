import { InvalidInput, Unauthenticated } from "@wack/io/errors.ts";
import { Result, type InferOk } from "better-result";
import type { ToolContext } from "eve/tools";

import { findUser } from "../lib/commit-overflow/avatar.ts";
import { discordRest } from "../lib/discord/client.ts";
import { getRedis } from "../redis.ts";
import { requesterOf } from "./discord.ts";

export const NOT_IN_DISCORD = new Unauthenticated({
  reason: "Commit Overflow tools only work in the Purdue Hackers Discord server.",
});

const UNKNOWN_MEMBER = new InvalidInput({
  subject: "Discord member",
  issues: [
    "Commit Overflow information unavailable. Use an active Purdue Hackers member's mention, ID or exact username.",
  ],
});

/** Resolve the caller before creating clients or reading private state. */
export function toolContext(ctx: ToolContext, timeoutMs = 20_000) {
  const requester = requesterOf(ctx.session.auth.current);
  if (!requester) return Result.err(NOT_IN_DISCORD);
  const redis = getRedis();
  return Result.ok({
    requester,
    rest: discordRest(),
    redis,
    signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(timeoutMs)]),
  });
}
export type RequestedContext = InferOk<ReturnType<typeof toolContext>>;

/** Resolve mentions and usernames against live guild membership. */
export function resolveMember(member: string | undefined, c: RequestedContext) {
  return Result.gen(async function* () {
    const result = await findUser(member, {
      rest: c.rest,
      requesterId: c.requester.id,
      signal: c.signal,
    });
    const user = yield* result.mapError((error) =>
      InvalidInput.is(error) ? UNKNOWN_MEMBER : error,
    );
    return Result.ok(user);
  });
}
