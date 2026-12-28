import { expect, test } from "bun:test";

import { wireNull } from "@repo/shared/json";

import { createRedactor, plainJson, redactAuditPreview } from "../../agent/lib/json.ts";

test("malformed previews never expose the original audit text", () => {
  for (const preview of ["", "secret", '{"token":"hidden"', '{"name":"…[truncated]']) {
    expect(redactAuditPreview(preview)).toBe("[redacted malformed audit preview]");
  }
});

test("valid previews keep JSON scalars and redact nested sensitive fields", () => {
  for (const preview of ["null", "0", "false", '"ok"']) {
    expect(redactAuditPreview(preview)).toBe(preview);
  }
  expect(redactAuditPreview('{"message":"ok","items":[{"api_key":"hidden","value":4}]}')).toBe(
    '{"items":[{"api_key":"[redacted]","value":"[redacted]"}],"message":"ok"}',
  );
});

test("each audit boundary controls its own key pattern and breadth", () => {
  const redact = createRedactor({ sensitiveKey: /token/giu, maxArrayItems: 1, maxEntries: 3 });
  expect(redact([{ value: 0, token: "first", Token: "second", z: 2 }, 1])).toEqual([
    { token: "[redacted]", Token: "[redacted]", value: 0 },
  ]);
});

test("deep previews stop at eight levels before serializing", () => {
  const deep = "[".repeat(10_000) + "0" + "]".repeat(10_000);
  expect(redactAuditPreview(deep)).toBe("[".repeat(8) + '"[truncated]"' + "]".repeat(8));
});

test("integration results use JSON number and omission rules without invoking custom code", () => {
  let invoked = false;
  const input = {
    get password() {
      invoked = true;
      return "private";
    },
    toJSON() {
      invoked = true;
      return "private";
    },
    list: [undefined, Number.NaN, Infinity, -0],
    omit: undefined,
  };
  expect(plainJson(input)).toEqual({
    list: [wireNull, wireNull, wireNull, 0],
    password: "[redacted]",
  });
  expect(invoked).toBe(false);
  expect(plainJson(undefined)).toBe("[unserializable]");
  expect(plainJson(1n)).toBe("[unserializable]");
});
