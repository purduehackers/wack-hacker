import { panic } from "better-result";
export const env = process.env;

/** Resolve the same database for the cart and dataset providers. */
export function tursoConfig() {
  const url = process.env.TURSO_DATABASE_URL || panic("Database is unavailable");
  const authToken = process.env.TURSO_AUTH_TOKEN;
  return authToken ? { url, authToken } : { url };
}
