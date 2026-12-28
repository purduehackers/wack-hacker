import { defineConfig } from "drizzle-kit";

import { tursoEnv } from "./src/env/scripts.ts";

const { url, authToken } = tursoEnv();

export default defineConfig({
  dialect: "turso",
  schema: "./src/db/schemas/*.ts",
  out: "./migrations",
  dbCredentials: authToken === undefined ? { url } : { url, authToken },
});
