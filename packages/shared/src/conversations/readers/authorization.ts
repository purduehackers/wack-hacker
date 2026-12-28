import type { InvalidInput } from "../../errors.ts";
import type { RedisClient } from "../../redis/client.ts";
import { Result } from "../../result/index.ts";
import type { AuthorizationChallenge } from "../../wire.ts";
import { decodeAuthorizationChallenge } from "../../wire.ts";
import { redisValue } from "../io.ts";
import { authorizationChallengeKey } from "../keys.ts";

/** Read a dispatch's pending challenges without consuming a connection request. */
export class AuthorizationReader {
  private readonly redis: Pick<RedisClient, "get">;

  constructor(redis: Pick<RedisClient, "get">) {
    this.redis = redis;
  }

  /** Expiry or a successful connection makes the original button stale. */
  async challenge(
    dispatchId: string,
    authorizationId: string,
  ): Promise<Result<AuthorizationChallenge | undefined, InvalidInput>> {
    const raw: unknown = await this.redis.get(
      authorizationChallengeKey(dispatchId, authorizationId),
    );
    if (raw === null || raw === undefined) return Result.ok(undefined);
    return decodeAuthorizationChallenge(redisValue(raw));
  }
}
