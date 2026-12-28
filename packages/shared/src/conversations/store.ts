/** @fileoverview Readers inspect conversation records and writers perform atomic transitions. */

import type { RedisClient } from "../redis/client.ts";
import { Result } from "../result/index.ts";
import { resetKey } from "./keys.ts";
import { AuthorizationReader } from "./readers/authorization.ts";
import { DelegationReader } from "./readers/delegation.ts";
import { DeliveryReader } from "./readers/delivery.ts";
import { ExecutionReader } from "./readers/execution.ts";
import { InteractionReader } from "./readers/interaction.ts";
import { RenderReader } from "./readers/render.ts";
import { AuthorizationWriter } from "./writers/authorization.ts";
import { CancellationWriter } from "./writers/cancellation.ts";
import { DelegationWriter } from "./writers/delegation.ts";
import { DeliveryWriter } from "./writers/delivery.ts";
import { ExecutionWriter } from "./writers/execution.ts";
import { HitlWriter } from "./writers/hitl.ts";
import { InteractionWriter } from "./writers/interaction.ts";
import { RenderWriter } from "./writers/render.ts";
import { ScheduleWriter } from "./writers/schedule.ts";

/** Share a single Redis client across the delivery, render and interaction lifecycles. */
export function createConversationStore(deps: { readonly redis: RedisClient }) {
  const { redis } = deps;
  const deliveries = new DeliveryReader(redis);
  return {
    /** Pin a continuation and each of its dispatches to the owning deployment. */
    executions: new ExecutionReader(redis),
    execution: new ExecutionWriter(redis),
    /** The queue and active turn for each conversation. */
    deliveries,
    delivery: new DeliveryWriter(redis),
    /** Compare the latest intent with the current state on Discord. */
    renders: new RenderReader(redis),
    render: new RenderWriter(redis),
    /** Keep the exact command for retries until the deployment acknowledges it. */
    cancellations: new CancellationWriter(redis),
    /** One component click, and the receipt that makes its retry idempotent. */
    interactions: new InteractionReader(redis),
    interaction: new InteractionWriter(redis),
    /** Track the child session for each delegated turn. */
    delegations: new DelegationReader(redis),
    delegation: new DelegationWriter(redis),
    /** Third-party consent challenges hanging off a dispatch. */
    authorizationChallenges: new AuthorizationReader(redis),
    authorizations: new AuthorizationWriter(redis),
    /** Only their own scripts read answer claims and schedule receipts. */
    hitl: new HitlWriter(redis),
    schedules: new ScheduleWriter(redis),

    /**
     * A reset must still own the barrier and wait for any delivery into Eve.
     * The ingress lease on the active record marks that interval.
     */
    resetCutoverStatus: async (
      continuationKey: string,
      resetId: string,
    ): Promise<"ready" | "stale" | "busy"> => {
      const owner = await redis.get(resetKey(continuationKey));
      if (owner !== resetId) return "stale";
      const current = await deliveries.readStrict(continuationKey);
      if (Result.isError(current)) return "busy";
      const record = current.value;
      if (record?.ingress === undefined) return "ready";
      return record.ingress.expiresAtMs > Date.now() ? "busy" : "ready";
    },
  };
}

export type ConversationStore = ReturnType<typeof createConversationStore>;
