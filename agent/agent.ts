import { defineAgent } from "eve";

import { updates } from "./lib/updates.ts";

export default defineAgent({
  defaultTools: false,
  experimental: { harness: updates },
  build: {
    externalDependencies: [
      "just-bash",
      "sharp",
      "@notionhq/notion-mcp-server",
      "@sentry/mcp-server",
    ],
  },
  limits: { sessionTimeoutMs: 2 * 60 * 60_000 },
  model: "meta/muse-ember-1.1",
});
