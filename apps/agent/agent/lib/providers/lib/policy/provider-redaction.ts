/**
 * @fileoverview Provider responses can contain credentials even inside nested objects.
 * Filter both audit inputs and tool results before they leave the provider.
 */
import { z } from "zod";

import { env } from "../../env.ts";
import { assertToolOutput, isString, type JsonValue } from "../serialization.ts";

const SENSITIVE_KEY =
  /(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|dsn|^salt$)/i;
const VALUE_SECRET_TOOLS = new Set([
  "create_project_env",
  "edit_project_env",
  "create_global_config_token",
  "create_sdk_key",
]);

/**
 * Audit input can contain non-JSON values. Redaction preserves primitive values
 * and leaves serialization checks to the output boundary.
 */
type ProviderValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | bigint
  | symbol
  | ((...args: never[]) => unknown)
  | ProviderValue[]
  | { [key: string]: ProviderValue };

/** The two arms the walk descends into, and the only values `seen` ever holds. */
type ProviderContainer = ProviderValue[] | { [key: string]: ProviderValue };

function isContainer(value: unknown): value is ProviderContainer {
  return Array.isArray(value) || z.util.isObject(value);
}

/** Remove bearer tokens and configured credentials even from free-form error text. */
export function redactProviderText(value: string): string {
  let redacted = value.replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, "Bearer [REDACTED]");
  for (const secret of [
    env.GITHUB_APP_PRIVATE_KEY,
    env.DISCORD_BOT_TOKEN,
    env.PHACK_TOKEN,
    env.CLOUDFLARE_API_TOKEN,
    env.LINEAR_API_KEY,
    env.PAYLOAD_CMS_API_KEY,
    env.COMMIT_OVERFLOW_SECRET,
    env.COMMIT_OVERFLOW_READER_SECRET,
    env.NOTION_TOKEN,
    env.HUNTER_API_KEY,
    env.CMS_MCP_TOKEN,
    env.RESEND_API_KEY,
    env.EXA_API_KEY,
    env.FIGMA_ACCESS_TOKEN,
    env.FIGMA_MCP_TOKEN,
    env.SERPAPI_API_KEY,
    env.ALEXANDRIA_MCP_TOKEN,
    env.ALEXANDRIA_API_TOKEN,
    env.AGENT_INGRESS_SECRET,
    env.TURSO_AUTH_TOKEN,
    env.BLOB_READ_WRITE_TOKEN,
    env.ALEXANDRIA_WACK_TOKEN,
    env.SENTRY_AUTH_TOKEN,
    env.SENTRY_API_TOKEN,
    env.VERCEL_API_TOKEN,
    env.BUFFER_API_KEY,
    env.ARTIFACT_READ_WRITE_TOKEN,
    env.ARTIFACT_PUBLIC_READ_WRITE_TOKEN,
  ]) {
    if (secret && secret.length >= 4) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

/** Mask sensitive fields and break cycles before sending input to the audit store. */
export function redactProviderSecrets(
  value: ProviderValue,
  toolName?: string,
  seen?: WeakSet<ProviderContainer>,
): ProviderValue;
export function redactProviderSecrets(
  value: unknown,
  toolName?: string,
  seen?: WeakSet<ProviderContainer>,
): unknown;
export function redactProviderSecrets(
  value: unknown,
  toolName?: string,
  seen = new WeakSet<ProviderContainer>(),
) {
  if (isString(value)) return redactProviderText(value);
  if (!isContainer(value)) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactProviderSecrets(item, toolName, seen));
  }
  const output: { [key: string]: ProviderValue } = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      (SENSITIVE_KEY.test(key) &&
        !(
          z.int().nonnegative().safeParse(entry).success &&
          /^(?:[a-z_]*tokens|token_?count)$/iu.test(key)
        )) ||
      (toolName === "cms" && /^(?:hash|sessions)$/iu.test(key)) ||
      (VALUE_SECRET_TOOLS.has(toolName ?? "") && /^(?:value|key)$/i.test(key))
    ) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = redactProviderSecrets(entry, toolName, seen);
    }
  }
  return output;
}

/** Require lossless JSON before and after redaction so masking cannot conceal invalid output. */
export function projectProviderOutput(output: unknown, toolName: string): JsonValue {
  return assertToolOutput(redactProviderSecrets(assertToolOutput(output), toolName));
}
