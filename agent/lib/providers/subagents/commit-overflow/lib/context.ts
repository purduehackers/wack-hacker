import { Result, type InferOk } from "better-result";
import type { ToolContext } from "eve/tools";

import { InvalidInput, Transient, Unauthenticated } from "../../../../../../shared/core/errors.ts";
import { isOptedOut } from "../../../../../../shared/core/privacy.ts";
import { env } from "../../../env.ts";
import { findUser } from "../../../lib/commit-overflow/avatar.ts";
import { getRedis } from "../../../shared/redis/client.ts";
import { discordRest } from "../../discord/lib/client.ts";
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
  const redis = getRedis({ url: env.REDIS_URL });
  return Result.ok({
    requester,
    rest: discordRest(),
    redis,
    signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(timeoutMs)]),
    optedOut: (id: string) =>
      Result.tryPromise({
        try: () => isOptedOut(redis, id),
        catch: () =>
          new Transient({ operation: "Check member privacy", detail: "Redis unavailable" }),
      }),
  });
}
export type RequestedContext = InferOk<ReturnType<typeof toolContext>>;

/** Give the same response for an unknown member and a member who opts out. */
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
    const privateMember = yield* Result.await(c.optedOut(user.id));
    if (privateMember) return Result.err(UNKNOWN_MEMBER);
    return Result.ok(user);
  });
}
