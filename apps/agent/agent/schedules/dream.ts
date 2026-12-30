import { defineSchedule, isScheduleAuth } from "eve/schedules";

import { expireArtifacts } from "../../lib/artifacts.ts";
import { dream } from "../../lib/memory/dream.ts";
import { planDream } from "../../lib/memory/planner.ts";

const timezone = "America/Indiana/Indianapolis";
const localHour = new Intl.DateTimeFormat("en-US", {
  timeZone: timezone,
  hour: "2-digit",
  hourCycle: "h23",
});

/** Four in the morning occurs exactly once on both daylight saving transition days. */
export function dailyDream(at: Date): boolean {
  return localHour.format(at) === "04";
}

export default defineSchedule({
  cron: "10 * * * *",
  timezone,
  async run({ appAuth }) {
    if (!isScheduleAuth(appAuth)) return;
    await expireArtifacts();
    await dream(planDream, { daily: dailyDream(new Date()) });
  },
});
