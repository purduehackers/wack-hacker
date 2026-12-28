/** @fileoverview Redis clients can return JSON text or values they already decoded. */

import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "../errors.ts";
import { stored } from "../json.ts";
import type { RedisClient } from "../redis/client.ts";

/** Decode JSON for wire decoders and preserve plain strings such as render outcomes. */
export function redisValue(raw: unknown): unknown {
  const text = z.string().safeParse(raw);
  if (!text.success) return raw;
  return Result.try((): unknown => JSON.parse(text.data)).unwrapOr(text.data);
}

/** Read a record back through the schema that owns it. Absent is not an error. */
export function decodeStored<S extends z.ZodType>(
  schema: S,
  subject: string,
  raw: unknown,
): Result<z.output<S> | undefined, InvalidInput> {
  if (raw === null || raw === undefined) return Result.ok(undefined);
  const parsed = stored(schema).safeParse(raw);
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(
    new InvalidInput({
      subject,
      issues: parsed.error.issues.map(({ message, path }) => `${path.join(".")}: ${message}`),
    }),
  );
}

/** Run a script whose whole answer is "did it happen". */
export async function evalFlag(
  redis: Pick<RedisClient, "eval">,
  script: string,
  keys: readonly string[],
  argv: readonly (string | number)[],
): Promise<boolean> {
  return Number(await redis.eval(script, [...keys], [...argv])) === 1;
}
