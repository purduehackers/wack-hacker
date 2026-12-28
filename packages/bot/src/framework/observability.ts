/**
 * Structured logging, tracing, and metrics for the long-running bot.
 *
 * Count and log expected failures. Only defects create Sentry issues.
 * Keep Discord and session IDs in logs so metric dimensions stay bounded.
 */

import { context, isSpanContextValid, trace } from "@opentelemetry/api";
import type { Attributes, Reporter, WideEvent } from "@repo/shared/result/observe";
import * as Sentry from "@sentry/bun";

/** Pure formatter for the wide event's one-line log form. */
function wideEventLine(event: WideEvent, traceId?: string): string {
  return JSON.stringify({
    ...event.attributes,
    event: "operation.completed",
    op: event.op,
    status: event.status,
    durationMs: event.durationMs,
    errorTag: event.errorTag,
    errorMessage: event.errorMessage,
    traceId,
  });
}

/** One counter per terminal operation and one latency sample when available. */
function recordOperationMetrics(event: WideEvent): void {
  const dimensions = { op: event.op, status: event.status };
  const attributes =
    event.errorTag === undefined ? dimensions : { ...dimensions, errorTag: event.errorTag };
  Sentry.metrics.count("bot.operation", 1, { attributes });
  if (event.durationMs !== undefined) {
    Sentry.metrics.distribution("bot.operation.duration", event.durationMs, {
      unit: "millisecond",
      attributes: dimensions,
    });
  }
}

/** W3C context used on durable bot→agent deliveries. */
export function activeTraceparent(): string | undefined {
  const span = trace.getSpanContext(context.active());
  let traceparent: string | undefined;
  if (span && isSpanContextValid(span)) {
    const flags = span.traceFlags.toString(16).padStart(2, "0");
    traceparent = `00-${span.traceId}-${span.spanId}-${flags}`;
  }
  return traceparent;
}

/** Restores a persisted W3C parent before starting the recovery consumer span. */
export function continueTrace<T>(traceparent: string | undefined, work: () => T): T {
  if (traceparent === undefined) return work();
  const match =
    /^(?!ff)[0-9a-f]{2}-((?!0{32})[0-9a-f]{32})-((?!0{16})[0-9a-f]{16})-([0-9a-f]{2})$/u.exec(
      traceparent,
    );
  if (match === null) return work();
  const [, traceId = "", spanId = "", flags = "00"] = match;
  const sampled = (Number.parseInt(flags, 16) & 1) === 1 ? "1" : "0";
  return Sentry.continueTrace(
    { sentryTrace: `${traceId}-${spanId}-${sampled}`, baggage: undefined },
    work,
  );
}

/** Ensures gateway and cron work has an active span before it crosses a durable seam. */
export function traceOperation<T>(op: string, work: () => T, attributes?: Attributes): T {
  const options = attributes === undefined ? { name: op, op } : { name: op, op, attributes };
  return Sentry.startSpan(options, work);
}

function activeTraceId(): string | undefined {
  const span = Sentry.getActiveSpan();
  return span?.spanContext().traceId;
}

export const consoleReporter: Reporter = {
  emit: (event) => {
    recordOperationMetrics(event);
    const line = wideEventLine(event, activeTraceId());
    if (event.status === "ok") console.info(line);
    else console.warn(line);
  },
  captureDefect: (error, context) => {
    // Defects keep their stack and are the only failures that create an issue.
    console.error(`defect op=${context.op}`, error);
    Sentry.withScope((scope) => {
      scope.setTag("operation", context.op);
      if (context.attributes !== undefined) scope.setAttributes(context.attributes);
      Sentry.captureException(error);
    });
  },
};
