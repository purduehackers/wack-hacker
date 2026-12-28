import type { InvalidInput } from "../../errors.ts";
import type { RedisClient } from "../../redis/client.ts";
import { Result } from "../../result/index.ts";
import type { RenderIntent, RenderTarget } from "../../wire.ts";
import { decodeRenderIntent, decodeRenderTarget } from "../../wire.ts";
import { decodeStored, redisValue } from "../io.ts";
import {
  AGENT_RENDER_READY_SET_KEY,
  dispatchIdFromRenderMember,
  renderIntentKey,
  renderOutcomeKey,
  renderProjectionKey,
  renderTargetKey,
} from "../keys.ts";
import type { StoredRenderProjection } from "../records/render.ts";
import { RenderOutcome, renderProjectionSchema } from "../records/render.ts";

/** Read the desired reply, destination, visible messages and outcome without claiming a delivery. */
export class RenderReader {
  private readonly redis: Pick<RedisClient, "get" | "smembers">;

  constructor(redis: Pick<RedisClient, "get" | "smembers">) {
    this.redis = redis;
  }

  /** Dispatches with a paint outstanding. */
  async pending(): Promise<readonly string[]> {
    const advertised = await this.redis.smembers(AGENT_RENDER_READY_SET_KEY);
    return advertised.flatMap((entry) => {
      const dispatchId = dispatchIdFromRenderMember(entry);
      return dispatchId === undefined ? [] : [dispatchId];
    });
  }

  /** The agent may publish its first intent after the bot claims the delivery. */
  async intent(dispatchId: string): Promise<Result<RenderIntent | undefined, InvalidInput>> {
    const raw: unknown = await this.redis.get(renderIntentKey(dispatchId));
    if (raw === null || raw === undefined) return Result.ok(undefined);
    return decodeRenderIntent(redisValue(raw));
  }

  /** The bot fixes the destination when it queues the delivery. */
  async target(dispatchId: string): Promise<Result<RenderTarget | undefined, InvalidInput>> {
    const raw: unknown = await this.redis.get(renderTargetKey(dispatchId));
    if (raw === null || raw === undefined) return Result.ok(undefined);
    return decodeRenderTarget(redisValue(raw));
  }

  /** Start the first render at revision zero. Reuse the bot's initial reply if one exists. */
  async projection(
    dispatchId: string,
    anchorMessageId?: string,
  ): Promise<Result<StoredRenderProjection, InvalidInput>> {
    const raw: unknown = await this.redis.get(renderProjectionKey(dispatchId));
    const decoded = decodeStored(renderProjectionSchema, "render projection", raw);
    if (Result.isError(decoded)) return decoded;
    if (decoded.value !== undefined) return Result.ok(decoded.value);
    const initial: StoredRenderProjection = { overflow: [], appliedRevision: 0 };
    if (anchorMessageId !== undefined) initial.anchorMessageId = anchorMessageId;
    return Result.ok(initial);
  }

  /** Only a known terminal outcome can release the conversation. */
  async outcome(dispatchId: string): Promise<RenderOutcome | undefined> {
    const raw: unknown = await this.redis.get(renderOutcomeKey(dispatchId));
    return Object.values(RenderOutcome).find((outcome) => outcome === raw);
  }
}
