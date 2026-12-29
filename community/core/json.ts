/** @fileoverview Redis readers must support both raw JSON text and previously decoded values. */
import { Result } from "better-result";
import { z } from "zod";

import values from "../../shared/wire-values.json" with { type: "json" };

export const wireNull = values.absent;

/** Decode transport text before the domain schema checks fields and types. */
export function jsonCodec<S extends z.ZodType>(schema: S) {
  return z.preprocess((text, ctx) => {
    const input = z.string().safeParse(text);
    if (input.success) {
      const parsed = Result.try((): unknown => JSON.parse(input.data));
      if (Result.isOk(parsed)) return parsed.value;
    }
    ctx.addIssue({ code: "custom", message: "Invalid JSON text" });
    return z.NEVER;
  }, schema);
}

/** Support older clients that already decoded a Redis value. */
export function stored<S extends z.ZodType>(schema: S) {
  return z.union([jsonCodec(schema), schema]);
}
