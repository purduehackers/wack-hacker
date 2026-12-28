/**
 * @fileoverview Keep credentials out of integration results and audit previews.
 * Limit the walk before conversion so deep input cannot exhaust the call stack.
 */
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { z } from "zod";

import type { JsonValue } from "./serialization.ts";

const MAX_DEPTH = 8;
const scalar = z.union([z.string(), z.boolean(), z.number(), z.null()]);

/** Match JSON number conversion and omit values such as functions and symbols. */
function scalarValue(value: unknown) {
  if (Object.is(value, -0)) return 0;
  if (Number.isNaN(value) || value === Infinity || value === -Infinity) return wireNull;
  return scalar.safeParse(value).data;
}

/** Redaction budget. Caps and key pattern differ per boundary and are deliberate. */
export interface RedactionLimits {
  readonly sensitiveKey: RegExp;
  readonly maxArrayItems: number;
  readonly maxEntries: number;
}

/** Build the depth-, breadth- and key-capped redactor used at a single boundary. */
export function createRedactor(limits: RedactionLimits) {
  const { sensitiveKey } = limits;
  const redact = (value: unknown, key: string, depth: number): JsonValue | undefined => {
    if (sensitiveKey.global || sensitiveKey.sticky) sensitiveKey.lastIndex = 0;
    if (sensitiveKey.test(key)) return "[redacted]";
    if (depth >= MAX_DEPTH) return "[truncated]";
    if (Array.isArray(value)) {
      const length = Math.min(value.length, limits.maxArrayItems);
      return Array.from({ length }, (_, index) => {
        const item = Object.getOwnPropertyDescriptor(value, index)?.value;
        return redact(item, "", depth + 1) ?? wireNull;
      });
    }
    if (!z.util.isObject(value)) return scalarValue(value);
    const names = Object.keys(value)
      .sort((left, right) => left.localeCompare(right))
      .slice(0, limits.maxEntries);
    const entries: [string, JsonValue][] = [];
    for (const entryKey of names) {
      // Inspect data properties only. An integration can supply getters or a toJSON method.
      const item = Object.getOwnPropertyDescriptor(value, entryKey)?.value;
      const entry = redact(item, entryKey, depth + 1);
      if (entry !== undefined) entries.push([entryKey, entry]);
    }
    return Object.fromEntries(entries);
  };
  return (value: unknown) => redact(value, "", 0);
}

const redactJson = createRedactor({
  sensitiveKey:
    /authorization|cookie|credential|password|secret|token|api[-_]?key|private[-_]?key|^value$/iu,
  maxArrayItems: 100,
  maxEntries: 200,
});

/** Never expose the original integration result if conversion fails. */
export function plainJson(value: unknown): JsonValue {
  const redacted = Result.try(() => redactJson(value));
  if (Result.isError(redacted) || redacted.value === undefined) return "[unserializable]";
  return redacted.value;
}

/** A malformed audit row may still contain secrets. Never display its raw text. */
export function redactAuditPreview(preview: string): string {
  const decoded = Result.try((): unknown => JSON.parse(preview));
  if (Result.isError(decoded)) return "[redacted malformed audit preview]";
  return JSON.stringify(plainJson(decoded.value));
}
