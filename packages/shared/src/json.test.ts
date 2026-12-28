import { expect, test } from "bun:test";

import { z } from "zod";

import { encodeStored, jsonCodec, stored, wireNull } from "./json.ts";

test("JSON input rejects broken text before applying a permissive schema", () => {
  const parse = jsonCodec(z.string().nullable());
  expect(parse.safeParse("invalid").success).toBe(false);
  expect(parse.safeParse(wireNull).success).toBe(false);
  expect(parse.safeParse("null").data).toBeNull();
  expect(parse.safeParse('"valid"').data).toBe("valid");
});

test("Redis reads both decoded and serialized records without rounding Discord IDs", () => {
  const record = z.object({ id: z.string(), issued: z.int() });
  const reader = stored(record);
  const original = { id: "1123456789012345678", issued: 3100 };
  const encoded = encodeStored(record, original);
  expect(reader.safeParse(encoded).data).toEqual(original);
  expect(reader.safeParse(original).data).toEqual(original);
  expect(reader.safeParse(encoded.slice(0, -1)).success).toBe(false);
  expect(reader.safeParse('{"id": 123, "issued": 3100}').success).toBe(false);
});
