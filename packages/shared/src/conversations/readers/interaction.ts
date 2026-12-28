import type { InvalidInput } from "../../errors.ts";
import type { RedisClient } from "../../redis/client.ts";
import type { Result } from "../../result/index.ts";
import { decodeStored } from "../io.ts";
import { interactionReceiptKey } from "../keys.ts";
import type { InteractionReceipt } from "../records/interaction.ts";
import { interactionReceiptSchema } from "../records/interaction.ts";

/** Let the bot check the outcome of a click without claiming it again. */
export class InteractionReader {
  private readonly redis: Pick<RedisClient, "get">;

  constructor(redis: Pick<RedisClient, "get">) {
    this.redis = redis;
  }

  /** Distinguish a missing receipt from an invalid record. */
  async receipt(
    interactionId: string,
  ): Promise<Result<InteractionReceipt | undefined, InvalidInput>> {
    const raw: unknown = await this.redis.get(interactionReceiptKey(interactionId));
    return decodeStored(interactionReceiptSchema, "interaction receipt", raw);
  }
}
