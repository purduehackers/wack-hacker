/**
 * A Redis claim prevents duplicate mutations during gateway replays
 * and deployment overlap. Five minutes covers both windows and lets
 * Redis remove old claims without a sweep.
 */

import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

import type { Deduplicator } from "./events.ts";

const DEDUP_TTL_MS = 300_000;

/**
 * Include NaN and infinities so alerts classify all numeric rejections
 * as numbers, even though `z.number()` accepts only finite values.
 */
const numberSchema = z.union([
  z.number(),
  z.nan(),
  z.literal(Number.POSITIVE_INFINITY),
  z.literal(Number.NEGATIVE_INFINITY),
]);

const stringSchema = z.string();
const booleanSchema = z.boolean();
const bigintSchema = z.bigint();
const symbolSchema = z.symbol();
const functionSchema = z.function();

/**
 * Existing alert queries depend on the primitive names that JavaScript uses.
 * The object fallback includes null to preserve those queries.
 */
function failureTypeOf(cause: unknown): string {
  if (cause === undefined) return "undefined";
  if (stringSchema.safeParse(cause).success) return "string";
  if (booleanSchema.safeParse(cause).success) return "boolean";
  if (numberSchema.safeParse(cause).success) return "number";
  if (bigintSchema.safeParse(cause).success) return "bigint";
  if (symbolSchema.safeParse(cause).success) return "symbol";
  if (functionSchema.safeParse(cause).success) return "function";
  return "object";
}

/** Claim each key once. Refuse the operation and log an alert if Redis fails. */
export function createDeduplicator(redis: RedisClient): Deduplicator {
  return {
    claim: async (key: string) => {
      const claimed = await Result.tryPromise({
        try: () => redis.set(`dedup:${key}`, "1", { nx: true, px: DEDUP_TTL_MS }),
        catch: (cause) => cause,
      });

      if (Result.isError(claimed)) {
        console.error(
          JSON.stringify({
            event: "discord.dedup.unavailable",
            key,
            failureType:
              claimed.error instanceof Error ? claimed.error.name : failureTypeOf(claimed.error),
          }),
        );
        return false;
      }

      // Redis answers "OK" on a successful NX set and null when the key existed.
      return claimed.value === "OK";
    },
  };
}
