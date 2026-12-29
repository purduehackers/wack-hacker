/**
 * @fileoverview The agent and bot share the same durable record formats.
 * The agent also reads Redis counters and accepts JSON objects as tool inputs.
 */

import { json, z } from "zod";

export { discordSnowflake } from "../../../../shared/core/formats.ts";
export { jsonCodec, stored as storedJson } from "../../../../shared/core/json.ts";

/** Decimal text on one side, a safe integer on the other. */
export const stringToInt = z.codec(z.string().regex(z.regexes.integer), z.int(), {
  decode: (text) => Number.parseInt(text, 10),
  encode: (value) => value.toString(),
});

/** Redis can return a counter as a number or decimal text. */
export const storedInt = z.union([z.int(), stringToInt]);

/**
 * Muse rejects a turn if any tool advertises a recursive schema.
 * Give the model an open object and validate nested values at the input boundary.
 */
export const toolJsonObject = z
  .preprocess(
    (input, ctx) => {
      if (!z.util.isPlainObject(input))
        ctx.addIssue({ code: "invalid_type", expected: "record", input });
      return input;
    },
    z.fromJSONSchema({ type: "object", additionalProperties: true }),
  )
  .pipe(z.record(z.string(), json()));
