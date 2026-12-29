import { Result } from "better-result";
import type { z } from "zod";

import { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { wireNull } from "../../../../../../shared/core/json.ts";

/** Report malformed responses without exposing the provider payload. */
export function malformedDiscordResponse(endpoint: string): UpstreamError {
  return new UpstreamError({
    service: "Discord",
    status: 502,
    detail: `${endpoint} returned a malformed response`,
  });
}

/** Validate the fields a tool reads before projecting the response. */
export function discordResponse<S extends z.ZodType>(
  schema: S,
  value: unknown,
  endpoint: string,
): Result<z.output<S>, UpstreamError> {
  const parsed = schema.safeParse(value);
  return parsed.success ? Result.ok(parsed.data) : Result.err(malformedDiscordResponse(endpoint));
}

/** Drop unset request fields while preserving explicit clears. */
export function compact<T extends { [K in keyof T]: T[K] }>(value: T): T {
  const pruned = { ...value };
  const entries: readonly (readonly [string, unknown])[] = Object.entries(pruned);
  for (const [key, entry] of entries) {
    if (entry === undefined) Reflect.deleteProperty(pruned, key);
  }
  return pruned;
}

const discordEpoch = 1_420_070_400_000n;

/** Read the creation time from the high bits of a validated Discord snowflake. */
export function snowflakeCreatedAt(id: string) {
  return Result.try({
    try: () => new Date(Number((BigInt(id) >> 22n) + discordEpoch)).toISOString(),
    catch: () => malformedDiscordResponse("snowflake creation time"),
  }).unwrapOr(wireNull);
}
