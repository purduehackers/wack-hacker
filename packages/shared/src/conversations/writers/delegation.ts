import { encodeStored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import { subagentKey } from "../keys.ts";
import type { Delegation } from "../records/delegation.ts";
import { DELEGATION_TTL_SECONDS, delegationSchema } from "../records/delegation.ts";

/**
 * Track one child session per dispatch.
 * One agent owns both transitions, so each new call replaces the previous one.
 */
export class DelegationWriter {
  private readonly redis: Pick<RedisClient, "set" | "del">;

  constructor(redis: Pick<RedisClient, "set" | "del">) {
    this.redis = redis;
  }

  /** Announce that this delivery is now waiting on a child session. */
  async begin(dispatchId: string, delegation: Delegation): Promise<void> {
    await this.redis.set(subagentKey(dispatchId), encodeStored(delegationSchema, delegation), {
      ex: DELEGATION_TTL_SECONDS,
    });
  }

  /** Stop following the child when it returns. */
  async end(dispatchId: string): Promise<void> {
    await this.redis.del(subagentKey(dispatchId));
  }
}
