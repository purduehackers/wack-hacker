import { defineSchedule } from "eve/schedules";

import { env } from "../env.ts";
import { cleanupArtifacts } from "../lib/artifacts/cleanup.ts";
import { reportSchedule } from "../lib/schedule/report.ts";

export default defineSchedule({
  cron: "30 8 * * *",
  run({ waitUntil }) {
    if (!env.AGENT_MAINTENANCE_ENABLED) return;
    waitUntil(reportSchedule("artifact-cleanup", cleanupArtifacts()));
  },
});
