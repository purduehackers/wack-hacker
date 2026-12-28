import { env } from "../../../env.ts";
import { createDomainRuntime } from "../../../lib/policy/domain-runtime.ts";
import { SHOPPING_TOOLS } from "./registry.ts";

export const SHOPPING_RUNTIME = createDomainRuntime({
  domain: "shopping",
  label: "Shopping",
  service: "Shopping",
  tools: SHOPPING_TOOLS,
  // Search and cart tools require different credentials.
  credentials: {
    SERPAPI_API_KEY: env.SERPAPI_API_KEY,
    TURSO_DATABASE_URL: env.TURSO_DATABASE_URL,
  },
});
