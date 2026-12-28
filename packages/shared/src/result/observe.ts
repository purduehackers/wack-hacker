/** @fileoverview Route failures through one reporter per process to avoid duplicate issues. */

import { isDefect, messageOf, tagOf } from "../errors.ts";
import type { Result } from "./index.ts";
import { Result as ResultOps } from "./index.ts";

/**
 * Extra dimensions on an event.
 *
 * Scalars only, because these end up as OTel attributes and as Sentry tags,
 * neither of which accepts a nested object. Keep the cardinality in mind: a
 * conversation id is a good attribute, a full message body is not.
 */
export type Attributes = Readonly<Record<string, string | number | boolean>>;

/** Emit one event per operation. Include identifiers needed to trace the failure. */
export interface WideEvent {
  readonly op: string;
  readonly status: "ok" | "error" | "defect";
  readonly errorTag?: string;
  readonly errorMessage?: string;
  readonly durationMs?: number;
  readonly attributes?: Attributes;
}

export interface Reporter {
  /** Emit the terminal wide event for a unit of work. */
  readonly emit: (event: WideEvent) => void;
  /** Report a genuine bug. Only ever called for defects. */
  readonly captureDefect: (
    error: unknown,
    context: { readonly op: string; readonly attributes?: Attributes },
  ) => void;
}

/** Count expected errors. Send only defects to the issue tracker. */
export function observe<T, E>(op: string, reporter: Reporter, result: Result<T, E>): Result<T, E> {
  return ResultOps.tapError(result, (error) => {
    const defect = isDefect(error);
    if (defect) reporter.captureDefect(error, { op });
    reporter.emit({
      op,
      status: defect ? "defect" : "error",
      errorTag: tagOf(error),
      errorMessage: messageOf(error),
    });
  });
}

/**
 * Wraps a unit of work so it emits exactly one wide event either way, with a
 * duration.
 */
export async function instrument<T, E>(
  op: string,
  reporter: Reporter,
  work: () => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const startedAt = Date.now();
  const result = await work();
  const durationMs = Date.now() - startedAt;

  if (result.status === "ok") {
    reporter.emit({ op, status: "ok", durationMs });
    return result;
  }

  const defect = isDefect(result.error);
  if (defect) reporter.captureDefect(result.error, { op });
  reporter.emit({
    op,
    status: defect ? "defect" : "error",
    errorTag: tagOf(result.error),
    errorMessage: messageOf(result.error),
    durationMs,
  });
  return result;
}
