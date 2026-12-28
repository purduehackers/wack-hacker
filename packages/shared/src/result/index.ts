import { Result } from "better-result";

export { Result, TaggedError, panic } from "better-result";

/** Convert a missing framework value to the caller's domain error. */
export function fromNullable<T, E>(value: T | null | undefined, onAbsent: () => E): Result<T, E> {
  if (value === undefined || value === null) return Result.err(onAbsent());
  return Result.ok(value);
}
