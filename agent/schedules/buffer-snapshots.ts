/** @fileoverview Keep the existing daily social analytics series in the same Turso database. */
import { Result } from "better-result";
import { defineSchedule } from "eve/schedules";

import { collectBufferSnapshots } from "../lib/providers/subagents/buffer/lib/snapshots.ts";
export default defineSchedule({
  cron: "0 9 * * *",
  run({ waitUntil }) {
    if (
      !process.env.BUFFER_API_KEY ||
      !process.env.BUFFER_ORGANIZATION_IDS ||
      ["0", "false"].includes(process.env.BUFFER_SNAPSHOTS_ENABLED ?? "")
    )
      return;
    waitUntil(
      collectBufferSnapshots(AbortSignal.timeout(240_000)).then((result) => {
        if (Result.isError(result)) console.warn("Buffer snapshot failed");
      }),
    );
  },
});
