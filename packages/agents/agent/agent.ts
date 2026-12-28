import { defineAgent } from "eve";

import { AGENT_MODEL } from "./lib/model.ts";

const TWO_HOURS_MS = 2 * 60 * 60_000;

export default defineAgent({
  build: { externalDependencies: ["@resvg/resvg-js", "just-bash", "sharp"] },
  ...AGENT_MODEL,
  compaction: { threshold: 0.8 },
  limits: {
    sessionTimeoutMs: TWO_HOURS_MS,
  },
});
