/**
 * @fileoverview Sentry metrics, trace propagation and per-turn usage for Eve.
 * Count each charge on the root session, where Eve includes delegated usage.
 */

import { context, trace } from "@opentelemetry/api";
import type { RedisClient } from "@repo/shared/redis";
import * as Sentry from "@sentry/node";
import { Result } from "better-result";
import { call, runs } from "eve/events";
import type { HookContext, HookEventMap } from "eve/hooks";
import { z } from "zod";

/** Sentry accepts scalar values for these metric dimensions. */
export type TelemetryAttribute = string | number | boolean;
/** Keep dimensions small and exclude message content and identifiers. */
export type TelemetryAttributes = Readonly<Record<string, TelemetryAttribute>>;

const TURN_TOKEN_TTL_SECONDS = 24 * 60 * 60;

/**
 * Increment the counter once per event and return [total, added].
 * Check the counter before we mark the event so Redis can retry a failed increment.
 */
export const ADD_TOKENS_ONCE_SCRIPT = `
if redis.call("SISMEMBER", KEYS[2], ARGV[3]) == 1 then
  return {tonumber(redis.call("GET", KEYS[1]) or "0"), 0}
end
local value = redis.call("INCRBY", KEYS[1], ARGV[1])
redis.call("SADD", KEYS[2], ARGV[3])
redis.call("EXPIRE", KEYS[1], ARGV[2])
redis.call("EXPIRE", KEYS[2], ARGV[2])
return {value, 1}
`;

type UsageContext = Pick<HookContext, "position" | "view"> & {
  readonly session: Pick<HookContext["session"], "id" | "parent">;
};

/** Eve keeps the stream position stable when a hook retries a fact. */
export function hookEventId(ctx: Pick<UsageContext, "session" | "position">): string {
  return `${ctx.session.id}:${ctx.position.line}:${ctx.position.index}`;
}

/** The Discord renderer reads this counter when the turn ends. */
export function turnTokenKey(sessionId: string, turnId: string): string {
  return `agent:turn-tokens:${sessionId}:${turnId}`;
}

// W3C trace context forbids all-zero identifiers.
const spanContext = z.object({
  traceId: z.string().regex(/^(?!0{32})[\da-f]{32}$/u),
  spanId: z.string().regex(/^(?!0{16})[\da-f]{16}$/u),
  traceFlags: z.int().min(0).max(255),
});

/** Eve owns the OpenTelemetry provider. Sentry keeps a separate context for its own spans. */
function activeSpanContext() {
  return (
    spanContext.safeParse(trace.getSpanContext(context.active())).data ??
    spanContext.safeParse(Sentry.getActiveSpan()?.spanContext()).data
  );
}

/** Correlate logs and audit entries with the same trace as outbound requests. */
export function currentTraceId(): string | undefined {
  return activeSpanContext()?.traceId;
}

/** Omit propagation when neither provider has a valid span. */
export function currentTraceparent(): string | undefined {
  const span = activeSpanContext();
  return (
    span && `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, "0")}`
  );
}

/** Use a stored trace when resuming work outside its original span. */
export function traceHeaders(explicit?: string): Readonly<Record<string, string>> {
  const traceparent = explicit ?? currentTraceparent();
  return traceparent === undefined ? {} : { traceparent };
}

/** Count occurrences or units of work by dimension. */
export function countAgentEvent(name: string, attributes: TelemetryAttributes, value = 1): void {
  Sentry.metrics.count(name, value, { attributes });
}

/** Report a measurement without aggregating it in the application. */
export function distributeAgentEvent(
  name: string,
  value: number,
  unit: string,
  attributes: TelemetryAttributes,
): void {
  Sentry.metrics.distribution(name, value, { unit, attributes });
}

/** Structured logs intentionally contain no prompts, outputs, or exception details. */
export function logAgentEvent(
  event: string,
  attributes: TelemetryAttributes,
  level: "info" | "warn" | "error" = "info",
): void {
  const body = JSON.stringify({ event, ...attributes, traceId: currentTraceId() });
  console[level](body);
}

/** Redis returns the running token total and a flag for the first delivery. */
export const tokenChargeReceipt = z.tuple([z.int().nonnegative(), z.literal([0, 1])]);

/**
 * Record input and output for the Discord footer. Track cache activity and cost separately.
 * Resolve the turn from the event or its owner. Late spend can arrive during a different turn.
 */
export async function recordUsageTelemetry(
  event: HookEventMap["usage.recorded"],
  ctx: UsageContext,
  redis: Pick<RedisClient, "eval">,
): Promise<void> {
  if (ctx.session.parent !== undefined) return;
  const { usage, owner, kind } = event.data;
  const tokens = usage.inputTokens + usage.outputTokens;
  const delegate =
    owner !== undefined && "callId" in owner ? call(ctx.view, owner.callId) : undefined;
  const turnId =
    event.scope?.turnId ??
    delegate?.turnId ??
    (owner !== undefined && "runId" in owner
      ? runs(ctx.view).find((run) => run.runId === owner.runId)?.turnId
      : undefined);
  if (turnId !== undefined && tokens > 0) {
    const key = turnTokenKey(ctx.session.id, turnId);
    const result = await Result.tryPromise(() =>
      redis.eval(
        ADD_TOKENS_ONCE_SCRIPT,
        [key, `${key}:events`],
        [tokens, TURN_TOKEN_TTL_SECONDS, hookEventId(ctx)],
      ),
    );
    const recorded = Result.isOk(result) && tokenChargeReceipt.safeParse(result.value).data;
    if (!recorded) {
      countAgentEvent("agent.turn_token_accounting", { status: "unavailable" });
    } else if (recorded[1] === 0) {
      return;
    }
  }

  const attributes: TelemetryAttributes =
    owner !== undefined && "callId" in owner
      ? { delegate: delegate?.name ?? "unknown" }
      : kind === "delegated-late"
        ? { delegate: "late" }
        : {};
  const directions = {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cache_read: usage.cacheReadTokens,
    cache_write: usage.cacheWriteTokens,
  };
  for (const [direction, value] of Object.entries(directions)) {
    if (value > 0) countAgentEvent("agent.tokens", { ...attributes, direction }, value);
  }
  if (usage.costUsd !== undefined && usage.costUsd >= 0) {
    distributeAgentEvent("agent.cost", usage.costUsd, "none", attributes);
  }
}
