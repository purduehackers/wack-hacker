/** @fileoverview Tagged failures keep caller decisions stable across HTTP and Redis boundaries. */
import { TaggedError } from "better-result";

/** The requested thing does not exist. Distinct from "you may not see it". */
export class NotFound extends TaggedError("NotFound")<{
  kind: string;
  id: string;
  message: string;
}> {
  constructor(props: { kind: string; id: string }) {
    super({ ...props, message: `${props.kind} not found: ${props.id}` });
  }
}

/** Also enforce role checks for named capabilities that bypass discovery. */
export class Forbidden extends TaggedError("Forbidden")<{
  required: string;
  actual: string;
  subject: string;
  message: string;
}> {
  constructor(props: { required: string; actual: string; subject: string }) {
    super({
      ...props,
      message: `${props.subject} requires role "${props.required}" but caller has "${props.actual}"`,
    });
  }
}

/** No authenticated principal. Converted from framework `null` at the edge. */
export class Unauthenticated extends TaggedError("Unauthenticated")<{
  reason: string;
  message: string;
}> {
  constructor(props: { reason: string }) {
    super({ ...props, message: `unauthenticated: ${props.reason}` });
  }
}

/** Upstream asked us to slow down, and said for how long. Retryable. */
export class RateLimited extends TaggedError("RateLimited")<{
  service: string;
  retryAfterMs: number;
  message: string;
}> {
  constructor(props: { service: string; retryAfterMs: number }) {
    super({
      ...props,
      message: `${props.service} rate limited; retry after ${props.retryAfterMs}ms`,
    });
  }
}

/** A failure a later attempt could plausibly survive. Retryable. */
export class Transient extends TaggedError("Transient")<{
  operation: string;
  detail: string;
  message: string;
}> {
  constructor(props: { operation: string; detail: string }) {
    super({ ...props, message: `${props.operation} failed transiently: ${props.detail}` });
  }
}

/** Retrying an ambiguous operation can repeat a side effect. */
export class RecoveryRequired extends TaggedError("RecoveryRequired")<{
  operation: string;
  detail: string;
  remediation: string;
  message: string;
}> {
  constructor(props: { operation: string; detail: string; remediation: string }) {
    super({
      ...props,
      message: `${props.operation} requires recovery: ${props.detail}; ${props.remediation}`,
    });
  }
}

/** Input failed validation. Never retryable: the same input fails identically. */
export class InvalidInput extends TaggedError("InvalidInput")<{
  subject: string;
  issues: readonly string[];
  message: string;
}> {
  constructor(props: { subject: string; issues: readonly string[] }) {
    super({ ...props, message: `invalid ${props.subject}: ${props.issues.join("; ")}` });
  }
}

/** An upstream service answered with a failure retrying will not fix. */
export class UpstreamError extends TaggedError("UpstreamError")<{
  service: string;
  status: number;
  detail: string;
  message: string;
}> {
  constructor(props: { service: string; status: number; detail: string }) {
    super({
      ...props,
      message: `${props.service} returned ${props.status}: ${props.detail}`,
    });
  }
}

/** A broken internal contract always counts as a defect. */
export class InvariantViolated extends TaggedError("InvariantViolated")<{
  invariant: string;
  detail: string;
  message: string;
}> {
  constructor(props: { invariant: string; detail: string }) {
    super({
      ...props,
      message: `invariant "${props.invariant}" violated: ${props.detail}`,
    });
  }
}

/** Union of every error this codebase raises deliberately. */
export type KnownError =
  | Forbidden
  | InvalidInput
  | InvariantViolated
  | NotFound
  | RateLimited
  | RecoveryRequired
  | Transient
  | Unauthenticated
  | UpstreamError;
