/**
 * @fileoverview Validate agent settings at startup. Each integration checks its optional
 * credentials on first use so local discovery works without production access.
 * The supervisor checks the separate bot credentials before starting a sandbox.
 */

import { badgeEnvironment, validateBadgeEnvironment } from "@repo/shared/env/badges";
import { digestPinnedImage } from "@repo/shared/formats";
import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

const secret = z.string().min(1);
/** Trim stray whitespace from dashboard input. */
const identifier = z.string().trim().min(1);
/** Limit service endpoints to HTTP and HTTPS. */
const httpUrl = z.url({ protocol: /^https?$/u });
/** Decimal string in, unit fraction out — unlike `z.coerce.number`, which accepts `" 0x10 "`. */
const unitFraction = z.codec(z.string().regex(z.regexes.number), z.number().min(0).max(1), {
  decode: (value) => Number.parseFloat(value),
  encode: (value) => value.toString(),
});

// Discovery builds can omit credentials. Keep schedule ownership explicit even when secrets are absent.
const schedules = z.object({
  AGENT_MAINTENANCE_ENABLED: z.stringbool().default(true),
  BUFFER_SNAPSHOTS_ENABLED: z.stringbool().default(false),
  BOT_SANDBOX_ENABLED: z
    .stringbool({ truthy: ["true"], falsy: ["false"], case: "sensitive" })
    .default(false),
});
const skipValidation = process.env["SKIP_ENV_VALIDATION"] === "1";

export const env = createEnv({
  server: {
    ...schedules.shape,
    /** Bearer the bot must present on every inbound channel route. */
    AGENT_INGRESS_SECRET: secret,
    /** Local fixtures can name the running deployment without Vercel metadata. */
    AGENT_EXECUTION_ID: identifier.optional(),
    AGENT_EXECUTION_TARGETS: identifier.optional(),
    VERCEL_DEPLOYMENT_ID: identifier.optional(),
    VERCEL: identifier.optional(),
    /** Where to wake the bot for durable parked/render markers. */
    BOT_URL: httpUrl,
    /** Bearer the agent presents to the bot. */
    BOT_INGRESS_SECRET: secret,

    /** Audit log, scheduled tasks, shopping cart. */
    TURSO_DATABASE_URL: identifier,
    TURSO_AUTH_TOKEN: secret.optional(),

    /** Render coordination, token budgets, tools, and schedules. */
    REDIS_URL: z.url({ protocol: /^rediss?$/u }),

    SENTRY_DSN: httpUrl.optional(),
    SENTRY_TRACES_SAMPLE_RATE: unitFraction.optional(),
    SENTRY_RELEASE: identifier.optional(),

    /** Each tool checks its integration credentials before use. */
    CLOUDFLARE_API_TOKEN: secret.optional(),
    CLOUDFLARE_ACCOUNT_ID: identifier.optional(),
    LINEAR_API_KEY: secret.optional(),
    NOTION_TOKEN: secret.optional(),
    GITHUB_APP_ID: secret.optional(),
    GITHUB_APP_PRIVATE_KEY: secret.optional(),
    GITHUB_APP_INSTALLATION_ID: secret.optional(),
    GITHUB_ORG: identifier.optional(),
    FIGMA_ACCESS_TOKEN: secret.optional(),
    FIGMA_TEAM_ID: identifier.optional(),
    HCB_ORG_SLUG: identifier.optional(),
    SERPAPI_API_KEY: secret.optional(),
    EXA_API_KEY: secret.optional(),
    ALEXANDRIA_WACK_TOKEN: z
      .string()
      .regex(/^[!-~]{32,1024}$/u)
      .optional(),
    PAYLOAD_CMS_API_KEY: secret.optional(),
    HUNTER_API_KEY: secret.optional(),
    BUFFER_API_KEY: secret.optional(),
    BUFFER_ORGANIZATION_IDS: identifier.optional(),
    ARTIFACT_READ_WRITE_TOKEN: secret.optional(),
    ARTIFACT_PUBLIC_READ_WRITE_TOKEN: secret.optional(),
    /**
     * Release upload and source maps, managed by the Vercel Sentry integration.
     * Its scopes are `project:read`, `project:releases`, `project:write` — the
     * subagent's tools read events and issues and cannot use it.
     */
    SENTRY_AUTH_TOKEN: secret.optional(),
    /** The subagent's own credential: a user token with `event:read`/`org:read`. */
    SENTRY_API_TOKEN: secret.optional(),
    SENTRY_ORG: identifier.optional(),
    VERCEL_API_TOKEN: secret.optional(),
    /** Short-link API configuration, also injected into the bot container. */
    PHACK_TOKEN: secret.optional(),
    PHACK_URL: httpUrl.default("https://phack.rs"),

    /** Immutable VCR image digest. */
    BOT_IMAGE: digestPinnedImage.optional(),
    /** Only the bot container uses these credentials. */
    DISCORD_BOT_TOKEN: secret.optional(),
    DISCORD_BOT_CLIENT_ID: secret.optional(),
    AGENT_URL: httpUrl.optional(),
    DASHBOARD_GLOBAL_CONFIG: secret.optional(),
    ...badgeEnvironment,
    COMMIT_OVERFLOW_SECRET: z.string().min(32).optional(),
    COMMIT_OVERFLOW_PREVIEW: secret.optional(),
    WELCOME_ENABLED: z.enum(["true", "false"]).optional(),
    SHIP_API_KEY: secret.optional(),
    PHACK_API_KEY: secret.optional(),
    GROQ_API_KEY: secret.optional(),
    AI_GATEWAY_API_KEY: secret.optional(),
    INSTAGRAM_USER_ID: identifier.optional(),
    INSTAGRAM_ACCESS_TOKEN: secret.optional(),
    /** Omit VERCEL_TOKEN for OIDC. Vercel supplies a project ID in either mode. */
    VERCEL_TOKEN: secret.optional(),
    VERCEL_TEAM_ID: secret.optional(),
    VERCEL_PROJECT_ID: secret.optional(),
  },
  createFinalSchema: (shape) => z.object(shape).superRefine(validateBadgeEnvironment),
  runtimeEnv: skipValidation ? { ...process.env, ...schedules.parse(process.env) } : process.env,
  emptyStringAsUndefined: true,
  skipValidation,
});

export type AgentEnv = typeof env;

/** Turso accepts local database URLs without an auth token. */
export function tursoConfig() {
  const url = env.TURSO_DATABASE_URL;
  const authToken = env.TURSO_AUTH_TOKEN;
  return authToken === undefined ? { url } : { url, authToken };
}
