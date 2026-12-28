/** @fileoverview Log model usage and charge each root session for its total spend. */

import { serializeError } from "@repo/shared/errors";
import { getRedis } from "@repo/shared/redis";
import { Result } from "better-result";
import { runs } from "eve/events";
import { defineHook } from "eve/hooks";

import { env } from "../../env.ts";
import { hookEventId, recordUsageTelemetry } from "../telemetry.ts";
import { requirePrincipal } from "./principal.ts";
import { type BudgetStore, getBudgetStore } from "./stores.ts";

/** Eve reports delegated spend to the parent. Charge each usage record only at the root. */
export function defineUsageHook(budgets: BudgetStore) {
  const redis = getRedis({ url: env.REDIS_URL });
  return defineHook({
    events: {
      "model.settled"(event, ctx) {
        if (event.data.generationId === undefined) return;
        console.info(
          JSON.stringify({
            event: "ai.generation",
            agent: ctx.agent.name,
            sessionId: ctx.session.id,
            runId: event.data.runId,
            gatewayGenerationId: event.data.generationId,
          }),
        );
      },
      async "usage.recorded"(event, ctx) {
        const { owner, usage } = event.data;
        if (owner !== undefined && "runId" in owner) {
          const turnId = event.scope?.turnId;
          const run = runs(ctx.view, turnId === undefined ? {} : { turnId }).find(
            (item) => item.runId === owner.runId,
          );
          console.info(
            JSON.stringify({
              event: "ai.usage",
              agent: ctx.agent.name,
              sessionId: ctx.session.id,
              turnId,
              runId: owner.runId,
              stepIndex: run?.step,
              finishReason: run?.finishReason,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              costUsd: usage.costUsd,
            }),
          );
        }

        await recordUsageTelemetry(event, ctx, redis);
        if (ctx.session.parent !== undefined) return;
        const principal = requirePrincipal(ctx.session.auth.current);
        if (Result.isError(principal)) return;
        const tokens = usage.inputTokens + usage.outputTokens;
        if (tokens === 0) return;
        const recorded = await budgets.add(
          principal.value.userId,
          tokens,
          hookEventId(ctx),
          ctx.now,
        );
        if (Result.isError(recorded)) {
          console.warn("AI usage budget write unavailable", serializeError(recorded.error));
        }
      },
    },
  });
}

export default defineUsageHook(getBudgetStore());
