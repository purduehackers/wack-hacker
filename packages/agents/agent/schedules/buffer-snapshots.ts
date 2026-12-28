import { defineSchedule } from "eve/schedules";

import { env } from "../env.ts";
import { reportSchedule } from "../lib/schedule/report.ts";
import { collectBufferSnapshots } from "../subagents/buffer/lib/snapshots.ts";

export default defineSchedule({
  cron: "0 9 * * *",
  run({ waitUntil }) {
    if (!env.BUFFER_SNAPSHOTS_ENABLED) return;
    const snapshots = collectBufferSnapshots(AbortSignal.timeout(240_000));
    waitUntil(reportSchedule("buffer-snapshots", snapshots));
  },
});
