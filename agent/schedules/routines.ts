/** @fileoverview Eve records reviewed work as the application. Only the Discord writer can publish it. */
import { Result } from "better-result";
import { defineSchedule, isScheduleAuth } from "eve/schedules";

import { database } from "../../shared/database.ts";
import { channelIds, discordId } from "../../shared/policy.ts";
import { RoutineStore } from "../../shared/routine-store.ts";
import { scheduled } from "../../shared/routines.ts";
import { actionStore } from "../lib/actions.ts";

async function enqueue(now: number) {
  const pending = scheduled(now);
  const bot = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID);
  const privateIds = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "");
  const db = database();
  if (!bot.success || !privateIds.success || !db) return;
  const store = new RoutineStore(db, bot.data);
  await store.due(now, 0);
  for (const job of pending) {
    if (!privateIds.data.includes(job.destinationId)) await store.schedule(job);
  }
}

/** Expire approvals even when all community routines are off. */
async function recoverActions() {
  const result = await actionStore()?.recover({ memory: true });
  if (result && Result.isError(result)) console.warn("Action recovery deferred");
}

export default defineSchedule({
  cron: "*/5 * * * *",
  timezone: "America/Indiana/Indianapolis",
  async run({ appAuth }) {
    if (!isScheduleAuth(appAuth)) return;
    const [actions, routines] = await Promise.all([
      Result.tryPromise(recoverActions),
      Result.tryPromise(() => enqueue(Date.now())),
    ]);
    if (Result.isError(actions)) console.warn("Action recovery unavailable");
    if (Result.isError(routines)) console.warn("Routine scheduling deferred");
  },
});
