/** @fileoverview Eve records reviewed work as the application. Only the Discord writer can publish it. */
import { Result } from "better-result";
import { defineSchedule, isScheduleAuth } from "eve/schedules";

import { database } from "../../shared/database.ts";
import { channelIds, channelPolicy, discordId } from "../../shared/policy.ts";
import { dueReminders, recoverReminders } from "../../shared/reminders.ts";
import { RoutineStore } from "../../shared/routine-store.ts";
import { plans, scheduled, triggered } from "../../shared/routines.ts";
import { actionStore } from "../lib/actions.ts";
import { dueCommitments } from "../lib/memory/commitments.ts";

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
  const config = plans();
  for (const kind of ["reminder", "commitment-due"] as const) {
    if (!Object.values(config).some((plan) => plan.routines.includes(kind))) continue;
    const scheduledDue = await Result.tryPromise(async () => {
      const available =
        kind === "reminder" ? await dueReminders(db, bot.data, now) : await dueCommitments(db, now);
      for (const source of available) {
        const destination = source.destinationId;
        const policy = channelPolicy(destination);
        if (privateIds.data.includes(destination) !== (policy.environment === "organizer"))
          continue;
        const job = triggered(kind, source, config[destination], policy);
        if (job && now >= job.scheduledAt && now < job.expiresAt) await store.schedule(job);
      }
    });
    if (Result.isError(scheduledDue)) console.warn("Deferred due reminder or commitment", kind);
  }
}

/** Expire approvals even when all community routines are off. */
async function recoverActions() {
  const result = await actionStore()?.recover({ memory: true });
  if (result && Result.isError(result)) console.warn("Action recovery deferred");
  if (!Object.values(plans()).some((plan) => plan.routines.includes("reminder"))) return;
  const bot = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  const db = database();
  if (bot && db) await recoverReminders(db, bot, Date.now());
}

export default defineSchedule({
  cron: "* * * * *",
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
