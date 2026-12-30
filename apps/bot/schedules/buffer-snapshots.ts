import { collectBufferSnapshots } from "@wack/buffer/snapshots.ts";
import { Result } from "better-result";

import type { Schedule } from "../framework/schedules.ts";
/** Keep the existing 09:00 UTC Buffer series in Turso. */
export const bufferSnapshots: Schedule = {
  name: "buffer-snapshots",
  cron: "0 9 * * *",
  timezone: "UTC",
  async run({ renew }) {
    if (!(await renew())) return Result.ok();
    return collectBufferSnapshots(AbortSignal.timeout(240_000));
  },
};
