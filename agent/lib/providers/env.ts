import { panic } from "better-result";
export const env: Record<string, string | undefined> & { REDIS_URL: string } = {
  ...process.env,
  get REDIS_URL() {
    return process.env.REDIS_URL || panic("Redis is unavailable");
  },
};
/** Resolve the same database for the cart and dataset providers. */
export function tursoConfig() {
  const url = process.env.TURSO_DATABASE_URL || panic("Database is unavailable");
  const authToken = process.env.TURSO_AUTH_TOKEN;
  return authToken ? { url, authToken } : { url };
}
