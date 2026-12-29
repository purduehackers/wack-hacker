/** @fileoverview Keep the existing daily social analytics series in the same Turso database. */
import { panic, Result } from "better-result";
import { defineSchedule, isScheduleAuth } from "eve/schedules";

import { collectBufferSnapshots } from "../lib/providers/buffer/snapshots.ts";
export default defineSchedule({
  cron: "0 9 * * *",
  async run({ appAuth }) {
    if (!isScheduleAuth(appAuth)) return;
    const result = await collectBufferSnapshots(AbortSignal.timeout(240_000));
    if (Result.isError(result)) panic("Buffer daily snapshot failed", result.error._tag);
    console.info("Buffer account verified and daily observation present");
  },
});
