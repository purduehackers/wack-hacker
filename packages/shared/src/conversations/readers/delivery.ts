import { z } from "zod";

import { stored } from "../../json.ts";
import type { RedisClient } from "../../redis/client.ts";
import { Result } from "../../result/index.ts";
import type { ParkedPayload } from "../../wire.ts";
import { decodeParkedPayload } from "../../wire.ts";
import { redisValue } from "../io.ts";
import {
  activeKey,
  AGENT_READY_SET_KEY,
  continuationKeyFromQueueMember,
  parkedKey,
  pendingKey,
  QUEUE_INDEX_KEY,
  resetPendingKey,
} from "../keys.ts";
import { leaseExpired } from "../lease.ts";
import type { DeliveryRecord } from "../records/delivery.ts";
import { deliveryRecordSchema } from "../records/delivery.ts";
import { readOwnership } from "./execution.ts";

const storedRecord = stored(deliveryRecordSchema);
const activeRecord = storedRecord.optional();

/** Steering needs the original request text even if the rest of the payload changes. */
const storedContent = stored(z.looseObject({ content: z.string() }));

/** A live session that can accept a steering request. */
export interface Holder {
  readonly sessionId: string;
  readonly dispatchId: string;
  /** Steering preserves the original request when the delivery includes text. */
  readonly content?: string;
}

/** The bot can only interrupt a live turn after Eve assigns its session. */
const liveHolder = storedRecord
  .refine((record) => record.phase === "live" && record.sessionId !== "")
  .transform(({ sessionId, dispatchId, deliveryRaw }): Holder => {
    const content = storedContent.safeParse(deliveryRaw).data?.content;
    return content ? { sessionId, dispatchId, content } : { sessionId, dispatchId };
  })
  .optional();

/** Keep delivery lookups separate from state transitions and lease renewal. */
export class DeliveryReader {
  private readonly redis: Pick<RedisClient, "eval" | "get" | "llen" | "smembers">;

  constructor(redis: Pick<RedisClient, "eval" | "get" | "llen" | "smembers">) {
    this.redis = redis;
  }

  /** Missing and malformed records both yield an empty lookup. */
  async read(continuationKey: string): Promise<DeliveryRecord | undefined> {
    const raw: unknown = await this.redis.get(activeKey(continuationKey));
    return activeRecord.safeParse(raw ?? undefined).data;
  }

  /** Routing and reset must distinguish a missing delivery from a malformed one. */
  async readStrict(continuationKey: string) {
    return readOwnership(
      this.redis,
      deliveryRecordSchema,
      "conversation delivery",
      activeKey(continuationKey),
    );
  }

  /** A live holder blocks the next claim until the current turn yields. */
  async holder(continuationKey: string): Promise<Holder | undefined> {
    const raw: unknown = await this.redis.get(activeKey(continuationKey));
    return liveHolder.safeParse(raw ?? undefined).data;
  }

  /** The sweep can recover a turn once its lease expires. */
  async lapsed(continuationKey: string, now: number): Promise<boolean> {
    const record = await this.read(continuationKey);
    return record !== undefined && leaseExpired(record.turn, now);
  }

  /** Only a valid marker can identify a parked turn. */
  async parked(continuationKey: string): Promise<ParkedPayload | undefined> {
    const raw: unknown = await this.redis.get(parkedKey(continuationKey));
    const decoded =
      raw === null || raw === undefined
        ? Result.ok(undefined)
        : decodeParkedPayload(redisValue(raw));
    return decoded.unwrapOr(undefined);
  }

  /** A reset diverts new messages into a second queue that also counts for routing. */
  async queueDepth(continuationKey: string, includeDiverted = false): Promise<number> {
    const pending = await this.redis.llen(pendingKey(continuationKey));
    if (!includeDiverted) return pending;
    return pending + (await this.redis.llen(resetPendingKey(continuationKey)));
  }

  /** Every conversation with work outstanding. */
  async conversations(): Promise<readonly string[]> {
    return continuationKeys(await this.redis.smembers(QUEUE_INDEX_KEY));
  }

  /** Conversations where the bot still needs to reconcile a parked turn. */
  async awaitingReconcile(): Promise<readonly string[]> {
    return continuationKeys(await this.redis.smembers(AGENT_READY_SET_KEY));
  }
}

/** Skip malformed entries so a single bad key cannot stall the sweep. */
function continuationKeys(members: readonly unknown[]): readonly string[] {
  return members.flatMap((entry) => {
    const continuationKey = continuationKeyFromQueueMember(entry);
    return continuationKey === undefined ? [] : [continuationKey];
  });
}
