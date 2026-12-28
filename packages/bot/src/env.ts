/**
 * The bot keeps queues and social post history in Redis.
 * Only the agent needs Turso credentials for audit logs, scheduled tasks and shopping carts.
 * Add variables with their consumers and document them in the root `.env.example`.
 */

import { badgeEnvironment, validateBadgeEnvironment } from "@repo/shared/env/badges";
import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";

import { previewConfig } from "./integrations/commit-overflow.ts";

/**
 * Keep credentials verbatim. The agent supervisor injects its own secrets into the bot.
 * `bearerMatches` compares bytes, so trimming either side can break all callbacks.
 */
const secret = z.string().min(1);

/**
 * A decimal port, parsed rather than coerced.
 *
 * `z.coerce.number()` runs `Number()`, which happily accepts `" 8080 "`, `0x1F`
 * and `1e3`. Requiring the digits first means the value in the environment is
 * the value the process binds.
 */
const port = z
  .string()
  .regex(z.regexes.integer)
  .transform((value) => Number.parseInt(value, 10))
  .pipe(z.int().positive());

export const env = createEnv({
  server: {
    /** Gateway login and every outbound Discord REST call. */
    DISCORD_BOT_TOKEN: secret,
    /** Application id, used to register slash commands at startup. */
    DISCORD_BOT_CLIENT_ID: secret,

    /** Base URL of the eve deployment. No trailing slash. */
    AGENT_URL: z.url({ protocol: /^https?$/u }),
    AGENT_EXECUTION_TARGETS: z.string().trim().min(1).optional(),
    /** Bearer the bot presents to the agent. */
    AGENT_INGRESS_SECRET: secret,
    /** Bearer the agent must present on the parked callback. */
    BOT_INGRESS_SECRET: secret,

    REDIS_URL: z.url({ protocol: /^rediss?$/u }),

    /**
     * Health server port. The Vercel Sandbox supervisor polls it, and Fly or a
     * homelab host uses it as a liveness probe — the same endpoint serves both.
     */
    PORT: port.default(8080),

    /** `/hack-night` bumps the dashboard's Global Config `version` key. */
    VERCEL_API_TOKEN: secret,
    DASHBOARD_GLOBAL_CONFIG: secret,
    ...badgeEnvironment,

    /** The shortener API uses its own credential, separate from PHACK_API_KEY. */
    PHACK_TOKEN: secret,
    PHACK_URL: z.url({ protocol: /^https?$/u }).default("https://phack.rs"),

    /** Payload CMS uses this key to attach image drops to event galleries. */
    PAYLOAD_CMS_API_KEY: secret,

    /** The winter forum bridge requires a shared signing key. */
    COMMIT_OVERFLOW_SECRET: z.string().min(32).optional(),
    COMMIT_OVERFLOW_PREVIEW: previewConfig.optional(),
    WELCOME_ENABLED: z.stringbool().default(false),

    /** Mirroring #ship posts to ships.purduehackers.com. */
    SHIP_API_KEY: secret,

    /**
     * Base URL of the Purdue Hackers API (api-v4) that receives mirrored
     * messages. No trailing slash.
     */
    PHACK_API_URL: z.url({ protocol: /^https?$/u }).default("https://api.purduehackers.com"),
    /**
     * Bearer for `POST /discord/bot` on the Purdue Hackers API — the API's
     * shared secret, under the same name on both sides. api-v4 answers 401,
     * not 403, when it is wrong.
     */
    PHACK_API_KEY: secret,

    /** Voice-message transcription via Groq whisper-large-v3-turbo. */
    GROQ_API_KEY: secret,
    AI_GATEWAY_API_KEY: secret,

    INSTAGRAM_USER_ID: z.string().regex(/^\d+$/u),
    INSTAGRAM_ACCESS_TOKEN: secret,

    SENTRY_DSN: z.url({ protocol: /^https?$/u }).optional(),
  },
  createFinalSchema: (shape) => z.object(shape).superRefine(validateBadgeEnvironment),
  runtimeEnv: process.env,
  /** Blank values in a .env file must fail the same checks as missing credentials. */
  emptyStringAsUndefined: true,
  /** Escape hatch for tooling that loads the module without credentials. */
  skipValidation: process.env["SKIP_ENV_VALIDATION"] === "1",
});
