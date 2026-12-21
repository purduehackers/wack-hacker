/**
 * Daily Commit Overflow reminders.
 *
 * A season day ends at 6 am Indianapolis time. Twelve hours before that, at
 * 6 pm, the bot pings each builder in their project thread if they have not
 * marked an update yet. After two completed days without a commit, the ping
 * also says how to turn the reminders off. The ping names however much time
 * is left, so a same-day catch-up stays accurate.
 */

import { remindersEnabled } from "@repo/shared/commit-overflow";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import type { Client, ThreadChannel } from "discord.js";

import type { Schedule } from "../framework/schedules.ts";
import { TIME_ZONE } from "../utils/dates.ts";
import { collectThread, listForumThreads, seasonThread, type Bridge } from "./commit-overflow.ts";

export const START = "2026-12-21";
export const END = "2027-01-11";
const FIRST_DAY_ENDS = Date.parse("2026-12-22T06:00:00-05:00");
const CLAIM_TTL_SECONDS = 3 * 24 * 60 * 60;
const HINT = "If you want to stop these reminders, use";

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

export const days = Array.from(
  { length: (Date.parse(END) - Date.parse(START)) / 86_400_000 + 1 },
  (_, i) => new Date(Date.parse(START) + 86_400_000 * i).toISOString().slice(0, 10),
);

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes) {
  const found = parts.find((entry) => entry.type === type);
  if (found === undefined) throw new Error(`Intl omitted ${type} for ${TIME_ZONE}`);
  return Number(found.value);
}

export function dayOf(timestamp: number) {
  const parts = dayFormatter.formatToParts(timestamp);
  const stamp = new Date(
    Date.UTC(
      part(parts, "year"),
      part(parts, "month") - 1,
      part(parts, "day") - Number(part(parts, "hour") < 6),
    ),
  )
    .toISOString()
    .slice(0, 10);
  return stamp < START && timestamp < FIRST_DAY_ENDS ? START : stamp;
}

export function dayEnds(day: string) {
  const next = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  return Date.parse(`${next}T06:00:00-05:00`);
}

export function reminderPlan(input: {
  readonly today: string;
  readonly committed: ReadonlySet<string>;
  readonly joined: string;
  readonly enabled: boolean;
}) {
  if (!input.enabled || !days.includes(input.today) || input.committed.has(input.today))
    return { ping: false, hint: false };
  let missed = 0;
  for (let i = days.indexOf(input.today) - 1; i >= 0; i--) {
    const day = days[i];
    if (day === undefined || day < input.joined) break;
    if (input.committed.has(day)) break;
    missed++;
  }
  return { ping: true, hint: missed >= 2 };
}

export function notificationsMention(commandId: string | undefined) {
  return commandId === undefined
    ? "`/commit-overflow notifications enable:false`"
    : `</commit-overflow notifications:${commandId}> enable:false`;
}

export function timeLeft(now: number, today: string) {
  const remaining = Math.max(0, dayEnds(today) - now);
  const totalMinutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0 && minutes === 0) return "less than a minute";
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

export function reminderMessage(
  owner: string,
  today: string,
  hint: boolean,
  commandId?: string,
  now = Date.now(),
) {
  const reset = Math.floor(dayEnds(today) / 1000);
  const line = `<@${owner}> ${timeLeft(now, today)} left to commit today! Post an update in this thread and react with 🟩 to count it. The day resets at <t:${reset}>.`;
  return hint ? `${line}\n\n-# HINT: ${HINT} ${notificationsMention(commandId)}.` : line;
}

export function shouldCatchUp(now: number) {
  const today = dayOf(now);
  if (!days.includes(today) || now >= dayEnds(today)) return false;
  // Opening day starts the feature in the afternoon, so catch up before 6 pm.
  if (today === START) return true;
  return part(dayFormatter.formatToParts(now), "hour") >= 18;
}

async function notificationsCommandId(client: Client<true>) {
  const guild =
    client.guilds.cache.get(DISCORD_GUILD_ID) ?? (await client.guilds.fetch(DISCORD_GUILD_ID));
  const registered = await guild.commands.fetch();
  return registered.find((entry) => entry.name === "commit-overflow")?.id;
}

export interface ReminderRedis {
  sismember(key: string, member: string): Promise<number>;
  set(
    key: string,
    value: unknown,
    options: { readonly nx?: boolean; readonly ex?: number },
  ): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface ReminderDeps {
  readonly redis: ReminderRedis;
  readonly bridge: Bridge;
  readonly now?: () => number;
  readonly commandId?: string;
}

function joinedDay(thread: ThreadChannel) {
  const created = thread.createdTimestamp;
  return created ? dayOf(created) : START;
}

function claimKey(thread: string, day: string) {
  return `wack:commit-overflow:reminded:v1:${thread}:${day}`;
}

export async function remindThread(thread: ThreadChannel, deps: ReminderDeps) {
  if (!seasonThread(thread) || !thread.ownerId || thread.archived) return false;
  const owner = thread.ownerId;
  if (await deps.bridge.optedOut(owner)) return false;
  const collected = await collectThread(thread, deps.bridge.optedOut, false, deps.bridge.grant);
  if (!collected) return false;
  const now = (deps.now ?? Date.now)();
  const today = dayOf(now);
  const committed = new Set(
    collected.snapshot.posts.map((post) => dayOf(post.posted)).filter((day) => days.includes(day)),
  );
  const plan = reminderPlan({
    today,
    committed,
    joined: joinedDay(thread),
    enabled: await remindersEnabled(deps.redis, owner),
  });
  if (!plan.ping) return false;
  const key = claimKey(thread.id, today);
  if ((await deps.redis.set(key, "1", { nx: true, ex: CLAIM_TTL_SECONDS })) !== "OK") return false;
  try {
    await thread.send({
      content: reminderMessage(owner, today, plan.hint, deps.commandId, now),
      allowedMentions: { users: [owner] },
    });
    return true;
  } catch (cause) {
    await deps.redis.del(key);
    throw cause;
  }
}

export async function runReminders(
  client: Client<true>,
  bridge: Bridge,
  redis: ReminderDeps["redis"],
) {
  if (!days.includes(dayOf(Date.now()))) return { sent: 0, skipped: 0, failures: 0 };
  const commandId = await notificationsCommandId(client);
  const seasonThreads = await listForumThreads(client);
  let sent = 0;
  let skipped = 0;
  let failures = 0;
  for (const project of seasonThreads) {
    try {
      const reminded = await remindThread(project, {
        redis,
        bridge,
        ...(commandId === undefined ? {} : { commandId }),
      });
      if (reminded) sent++;
      else skipped++;
    } catch {
      failures++;
    }
  }
  if (failures > 0) throw new Error(`Could not remind ${failures} threads`);
  return { sent, skipped, failures };
}

export function catchUpReminders(
  client: Client<true>,
  bridge: Bridge,
  redis: ReminderDeps["redis"],
  report: (cause: unknown) => void,
) {
  if (bridge.preview || !shouldCatchUp(Date.now())) return;
  void runReminders(client, bridge, redis).then(
    (result) =>
      console.info(
        `Commit Overflow reminder catch-up sent ${result.sent}, skipped ${result.skipped}`,
      ),
    report,
  );
}

export function reminderSchedule(bridge: Bridge, redis: ReminderDeps["redis"]): Schedule {
  return {
    name: "commit-overflow.remind",
    cron: "0 18 * * *",
    run: ({ client }) =>
      Result.tryPromise({
        try: async () => {
          await runReminders(client, bridge, redis);
        },
        catch: (cause) =>
          new Transient({
            operation: "remind Commit Overflow builders",
            detail: messageOf(cause),
          }),
      }),
  };
}
