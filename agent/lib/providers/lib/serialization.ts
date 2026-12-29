/** @fileoverview Reject provider values that Eve cannot deliver as JSON. */
import { Err, Ok, panic } from "better-result";
import { z } from "zod";

/**
 * @fileoverview Eve persists tool outputs and state as JSON.
 * Inspect descriptors before copying values so getters cannot run during validation.
 * Reject changes in meaning that a normal JSON round trip would hide.
 */
import { InvariantViolated } from "../../../../shared/core/errors.ts";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** The `JsonValue` arm that carries field names. */
export type JsonObject = { readonly [key: string]: JsonValue };

/** The two arms of `JsonValue` the walk recurses into, and the only values `ancestors` ever holds. */
type JsonContainer = JsonValue[] | JsonObject;

// Hoisted so the recursive walk reuses one schema per kind instead of rebuilding
// them at every node.
const stringSchema = z.string();
const booleanSchema = z.boolean();
const numberSchema = z.number();
const nanSchema = z.nan();
const bigintSchema = z.bigint();
const symbolSchema = z.symbol();
const functionSchema = z.function();

/** Shared with every other walk over `JsonValue` in this package. */
export function isString(value: unknown): value is string {
  return stringSchema.safeParse(value).success;
}

function isBoolean(value: unknown): value is boolean {
  return booleanSchema.safeParse(value).success;
}

/**
 * Include NaN and infinities so the guard can report non-finite numbers.
 */
function isNumber(value: unknown): value is number {
  return (
    numberSchema.safeParse(value).success ||
    nanSchema.safeParse(value).success ||
    value === Number.POSITIVE_INFINITY ||
    value === Number.NEGATIVE_INFINITY
  );
}

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return functionSchema.safeParse(value).success;
}

/**
 * Walk arrays and objects only. Callables cannot cross the JSON boundary.
 */
function isJsonContainer(value: unknown): value is JsonContainer {
  return Array.isArray(value) || z.util.isObject(value);
}

/**
 * The remaining invalid values need distinct diagnostics.
 */
function rejectedKind(value: unknown): string {
  if (bigintSchema.safeParse(value).success) return "bigint";
  if (symbolSchema.safeParse(value).success) return "symbol";
  return "function";
}

function fail(path: string, detail: string): never {
  const error = new InvariantViolated({
    invariant: "Eve JSON serialization boundary",
    detail: `${path}: ${detail}`,
  });
  panic(error.message, error);
}

function constructorName(value: { readonly [key: string]: JsonValue }): string {
  const constructor = Object.getPrototypeOf(value)?.constructor;
  return isFunction(constructor) && constructor.name !== "" ? constructor.name : "class instance";
}

function isResult(value: JsonContainer): boolean {
  if (value instanceof Ok || value instanceof Err) return true;
  const status = Object.getOwnPropertyDescriptor(value, "status")?.value;
  return (
    (status === "ok" || status === "error") &&
    isFunction(Object.getOwnPropertyDescriptor(value, "isOk")?.value) &&
    isFunction(Object.getOwnPropertyDescriptor(value, "isErr")?.value)
  );
}

function visitArray(value: unknown[], path: string, ancestors: Set<JsonContainer>): JsonValue[] {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail(path, "symbol properties are silently omitted by JSON.stringify");
  }
  for (const propertyName of Object.getOwnPropertyNames(value)) {
    if (propertyName === "length") continue;
    const index = Number(propertyName);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      String(index) !== propertyName ||
      index >= value.length
    ) {
      fail(
        `${path}.${propertyName}`,
        "extra array properties are silently omitted by JSON.stringify",
      );
    }
  }

  const output: JsonValue[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      fail(`${path}[${index}]`, "sparse array holes become null during JSON serialization");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor === undefined || !descriptor.enumerable) {
      fail(`${path}[${index}]`, "array elements must be enumerable data properties");
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      fail(`${path}[${index}]`, "accessor properties are not data-only JSON");
    }
    output.push(visit(descriptor.value, `${path}[${index}]`, ancestors));
  }
  return output;
}

function visitRecord(
  value: { readonly [key: string]: JsonValue },
  path: string,
  ancestors: Set<JsonContainer>,
): JsonValue {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(path, `${constructorName(value)} instances are not plain JSON objects`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    fail(path, "symbol properties are silently omitted by JSON.stringify");
  }

  const output: Record<string, JsonValue> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) fail(`${path}.${key}`, "property descriptor disappeared");
    if (!descriptor.enumerable) {
      fail(`${path}.${key}`, "non-enumerable properties are silently omitted by JSON.stringify");
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      fail(`${path}.${key}`, "accessor properties are not data-only JSON");
    }
    Object.defineProperty(output, key, {
      value: visit(descriptor.value, `${path}.${key}`, ancestors),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return output;
}

function visit(value: unknown, path: string, ancestors: Set<JsonContainer>): JsonValue {
  if (value === null || isString(value) || isBoolean(value)) return value;
  if (isNumber(value)) {
    if (!Number.isFinite(value)) fail(path, "non-finite numbers are not JSON values");
    if (Object.is(value, -0)) fail(path, "negative zero does not survive a JSON round trip");
    return value;
  }
  if (value === undefined) fail(path, "undefined is silently omitted by JSON.stringify");
  if (!isJsonContainer(value)) fail(path, `${rejectedKind(value)} is not a JSON value`);
  if (isResult(value)) {
    fail(path, "Result must be unwrapped before crossing a JSON boundary");
  }
  if (ancestors.has(value)) fail(path, "cyclic references are not JSON values");

  ancestors.add(value);
  try {
    return Array.isArray(value)
      ? visitArray(value, path, ancestors)
      : visitRecord(value, path, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

/** Assert, without coercion, that a value survives Eve's JSON boundary faithfully. */
function assertJsonValue(value: unknown, boundary: string): JsonValue {
  return visit(value, boundary, new Set());
}

/** Runtime guard used by every authored Eve `defineTool` execute function. */
export function assertToolOutput(value: unknown): JsonValue {
  return assertJsonValue(value, "tool output");
}

/** Keep the inline Eve execute function while guarding every nested return path once. */
export async function guardToolExecution(run: () => unknown): Promise<JsonValue> {
  return assertToolOutput(await run());
}

/** Runtime guard used directly by every authored Eve `defineState` initializer. */
export function assertStateValue<const T extends JsonValue>(value: T): T {
  assertJsonValue(value, "state initial value");
  return value;
}
