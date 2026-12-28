/** @fileoverview Each CLI validates credentials only when it needs the corresponding service. */

import { z } from "zod";

const redisEnvSchema = z.object({
  REDIS_URL: z.url({ protocol: /^rediss?$/u }),
});

/** Require a native Redis connection URL before opening a socket. */
export function redisEnv() {
  const parsed = redisEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error(`invalid Redis environment:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  return { url: parsed.data.REDIS_URL };
}

const tursoEnvSchema = z.object({
  /** LibSQL also accepts file URLs and bare local paths. */
  TURSO_DATABASE_URL: z.string().min(1),
  TURSO_AUTH_TOKEN: z.string().optional(),
});

/** Accept a missing or empty auth token for local databases. */
export function tursoEnv() {
  const parsed = tursoEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error(`invalid Turso environment:\n${z.prettifyError(parsed.error)}`);
    process.exit(1);
  }
  return {
    url: parsed.data.TURSO_DATABASE_URL,
    authToken: parsed.data.TURSO_AUTH_TOKEN || undefined,
  };
}
