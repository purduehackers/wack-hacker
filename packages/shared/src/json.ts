/** @fileoverview Redis readers must support both raw JSON text and previously decoded values. */
import { panic, Result } from "better-result";
import { z } from "zod";

import values from "./wire-values.json" with { type: "json" };

/** An explicit JSON null clears a field in APIs that treat omission as no change. */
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

/** A writer must never persist an invalid internal record that its reader cannot recover. */
export function encodeStored<S extends z.ZodType>(schema: S, record: z.output<S>): string {
  const encoded = schema.safeEncode(record);
  if (!encoded.success) return panic("Invalid internal storage record", encoded.error);
  const text = Result.try(() => JSON.stringify(encoded.data));
  if (Result.isError(text) || text.value === undefined)
    return panic("Internal storage record cannot be serialized");
  return text.value;
}
