/**
 * @fileoverview Send daily Commit Overflow reminders in each project thread.
 *
 * A season day ends at 6 am Indianapolis time. Twelve hours before that, at
 * 6 pm, the bot pings each builder in their project thread if they have not
 * marked an update yet. After two completed days without a commit, the ping
 * also says how to turn the reminders off. The ping names however much time
 * is left, so a same-day catch-up stays accurate.
 */

import { createHash } from "node:crypto";

import { panic, Result } from "better-result";
import { DiscordAPIError, type Client, type ThreadChannel } from "discord.js";

import { remindersEnabled } from "../core/commit-overflow.ts";
import { DISCORD_GUILD_ID } from "../core/discord/index.ts";
import { messageOf, Transient } from "../core/errors.ts";
import type { Schedule } from "../framework/schedules.ts";
import { TIME_ZONE } from "../utils/dates.ts";
import {
  collectThread,
  fenced,
  listForumThreads,
  PREVIEW_END,
  seasonThread,
  type Bridge,
} from "./commit-overflow.ts";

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
  if (found === undefined) return panic(`Intl omitted ${type} for ${TIME_ZONE}`);
  return Number(found.value);
}

/** Count updates before 6 am toward the previous day, starting on opening day. */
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

// Only listed days have a deadline. This winter season stays on Eastern Standard Time.
const deadlines = new Map(
  days.map((day) => [day, Date.parse(`${day}T06:00:00-05:00`) + 86_400_000]),
);

/** Get the next 6 am reset for a winter season day in Indianapolis. */
export function dayEnds(day: string) {
  return deadlines.get(day);
}

/** Include the opt-out hint after two consecutive missed days since the builder joined. */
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

/** Show plain command text when Discord has no registered command to link. */
export function notificationsMention(commandId: string | undefined) {
  return commandId === undefined
    ? "`/commit-overflow notifications enable:false`"
    : `</commit-overflow notifications:${commandId}> enable:false`;
}

/** Report the time left until reset, even when the bot starts late. */
export function timeLeft(now: number, today: string) {
  const end = dayEnds(today);
  if (end === undefined) return "no deadline";
  const remaining = Math.max(0, end - now);
  const totalMinutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0 && minutes === 0) return "less than a minute";
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

/** Tell the builder how to mark an update before the next reset. */
export function reminderMessage(
  owner: string,
  today: string,
  hint: boolean,
  commandId?: string,
  now = Date.now(),
) {
  const end = dayEnds(today);
  if (end === undefined) return "There is no Commit Overflow deadline for this day.";
  const reset = Math.floor(end / 1000);
  const line = `<@${owner}> ${timeLeft(now, today)} left to commit today! Post an update in this thread and react with 🟩 to count it. The day resets at <t:${reset}>.`;
  return hint ? `${line}\n\n-# HINT: ${HINT} ${notificationsMention(commandId)}.` : line;
}

/** Allow catch-up from 6 pm until reset, or earlier on opening day. */
export function shouldCatchUp(now: number) {
  if (now < PREVIEW_END) return false;
  const today = dayOf(now);
  const end = dayEnds(today);
  if (end === undefined || now >= end) return false;
  // Opening day starts the feature in the afternoon, so catch up before 6 pm.
  if (today === START) return true;
  return now >= end - 12 * 60 * 60 * 1000;
}

function reminderFailure(cause: unknown) {
  return new Transient({ operation: "remind Commit Overflow builders", detail: messageOf(cause) });
}

function notificationsCommandId(client: Client<true>) {
  return Result.tryPromise({
    try: async () => {
      const guild =
        client.guilds.cache.get(DISCORD_GUILD_ID) ?? (await client.guilds.fetch(DISCORD_GUILD_ID));
      const registered = await guild.commands.fetch();
      return registered.find((entry) => entry.name === "commit-overflow")?.id;
    },
    catch: reminderFailure,
  });
}

export interface ReminderRedis {
  exists(key: string): Promise<number>;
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
  readonly commandId?: string | undefined;
}

function joinedDay(thread: ThreadChannel) {
  const created = thread.createdTimestamp;
  return created ? dayOf(created) : START;
}

function claimKey(thread: string, day: string) {
  return `wack:commit-overflow:reminded:v1:${thread}:${day}`;
}

/** Check preferences again after the history scan and the Redis reservation. */
async function permitted(deps: ReminderDeps, owner: string) {
  if (deps.bridge.publishable && !(await deps.bridge.publishable())) return false;
  if (await deps.bridge.optedOut(owner)) return false;
  if (!(await remindersEnabled(deps.redis, owner))) return false;
  return deps.bridge.active ? deps.bridge.active() : true;
}

/** Retain the claim when Discord gives no definitive rejection. */
async function dispatch(
  thread: ThreadChannel,
  deps: ReminderDeps,
  owner: string,
  today: string,
  hint: boolean,
) {
  const key = claimKey(thread.id, today);
  const claimed = await Result.tryPromise({
    try: () => deps.redis.set(key, "1", { nx: true, ex: CLAIM_TTL_SECONDS }),
    catch: reminderFailure,
  });
  if (Result.isError(claimed)) return claimed;
  if (claimed.value !== "OK") return Result.ok(false);
  let attempted = false;
  const outcome = await Result.tryPromise(async () => {
    if (!(await permitted(deps, owner))) return false;
    const now = (deps.now ?? Date.now)();
    if (
      !shouldCatchUp(now) ||
      dayOf(now) !== today ||
      thread.ownerId !== owner ||
      thread.archived ||
      !seasonThread(thread)
    )
      return false;
    const payload = {
      content: reminderMessage(owner, today, hint, deps.commandId, now),
      allowedMentions: { users: [owner] },
      nonce: createHash("sha256").update(key).digest("hex").slice(0, 24),
      enforceNonce: true,
    };
    attempted = true;
    const posted = await thread.send(payload);
    return Boolean(posted?.id);
  });
  if (Result.isOk(outcome) && attempted)
    return outcome.value ? outcome : Result.err(reminderFailure("Discord returned no message ID"));
  if (Result.isError(outcome) && attempted) {
    const cause = outcome.error.cause;
    if (!(cause instanceof DiscordAPIError && [400, 401, 403, 404, 429].includes(cause.status)))
      return Result.err(reminderFailure("Discord did not confirm the reminder"));
  }
  const released = await Result.tryPromise({
    try: () => deps.redis.del(key),
    catch: reminderFailure,
  });
  if (Result.isError(released)) return released;
  return Result.isError(outcome) ? Result.err(reminderFailure(outcome.error.cause)) : outcome;
}

/** Reserve one reminder per thread and day. A restart skips threads with receipts. */
export async function remindThread(
  thread: ThreadChannel,
  deps: ReminderDeps,
): Promise<Result<boolean, Transient>> {
  const now = (deps.now ?? Date.now)();
  if (
    deps.bridge.preview ||
    !shouldCatchUp(now) ||
    !seasonThread(thread) ||
    !thread.ownerId ||
    thread.archived
  )
    return Result.ok(false);
  const owner = thread.ownerId;
  const today = dayOf(now);
  const existing = await Result.tryPromise({
    try: () => deps.redis.exists(claimKey(thread.id, today)),
    catch: reminderFailure,
  });
  if (Result.isError(existing)) return existing;
  if (existing.value) return Result.ok(false);
  const collected = await collectThread(thread, deps.bridge.optedOut, false, deps.bridge.grant);
  if (collected.isErr()) return collected;
  if (!collected.value) return Result.ok(false);
  const enabled = await Result.tryPromise({
    try: () => remindersEnabled(deps.redis, owner),
    catch: reminderFailure,
  });
  if (Result.isError(enabled)) return enabled;
  const committed = new Set(
    collected.value.snapshot.posts
      .map((post) => dayOf(post.posted))
      .filter((day) => days.includes(day)),
  );
  const plan = reminderPlan({
    today,
    committed,
    joined: joinedDay(thread),
    enabled: enabled.value,
  });
  if (!plan.ping) return Result.ok(false);
  return dispatch(thread, deps, owner, today, plan.hint);
}

/** Visit every project even if one thread fails to receive its reminder. */
export async function runReminders(
  client: Client<true>,
  bridge: Bridge,
  redis: ReminderDeps["redis"],
) {
  const now = Date.now();
  if (bridge.preview || !shouldCatchUp(now)) return Result.ok({ sent: 0, skipped: 0, failures: 0 });
  if (bridge.active && !(await bridge.active()))
    return Result.err(reminderFailure("Lost the gateway lease"));
  if (bridge.publishable && !(await bridge.publishable()))
    return Result.err(reminderFailure("The project forum is unavailable"));
  const commandId = await notificationsCommandId(client);
  if (Result.isError(commandId)) return commandId;
  const seasonThreads = await listForumThreads(client);
  if (Result.isError(seasonThreads)) return seasonThreads;
  let sent = 0;
  let skipped = 0;
  let failures = 0;
  for (const project of seasonThreads.value) {
    if (bridge.active && !(await bridge.active()))
      return Result.err(reminderFailure("Lost the gateway lease"));
    const reminded = await remindThread(project, { redis, bridge, commandId: commandId.value });
    if (Result.isError(reminded)) failures++;
    else if (reminded.value) sent++;
    else skipped++;
  }
  if (failures > 0) return Result.err(reminderFailure(`Could not remind ${failures} threads`));
  if (bridge.active && !(await bridge.active()))
    return Result.err(reminderFailure("Lost the gateway lease"));
  return Result.ok({ sent, skipped, failures });
}

/** On restart, use the first eligible gateway tick. Retry failed scans after 15 minutes. */
export function reminderCatchup(bridge: Bridge, redis: ReminderDeps["redis"]): Schedule {
  let next = 0;
  return {
    name: "commit-overflow.catchup",
    cron: "1-59 * * * *",
    run: async ({ client, renew }) => {
      const now = Date.now();
      const deadline = dayEnds(dayOf(now));
      if (bridge.preview || now < next || !shouldCatchUp(now) || !deadline)
        return Result.ok(undefined);
      next = now + 15 * 60_000;
      const result = await runReminders(client, fenced(bridge, renew), redis);
      if (Result.isError(result)) return result;
      next = deadline;
      return Result.ok(undefined);
    },
  };
}

/** Schedule reminders twelve hours before each daily reset. */
export function reminderSchedule(bridge: Bridge, redis: ReminderDeps["redis"]): Schedule {
  return {
    name: "commit-overflow.remind",
    cron: "0 18 * * *",
    run: async ({ client, renew }) => {
      const result = await runReminders(client, fenced(bridge, renew), redis);
      if (Result.isError(result)) return result;
      return Result.ok(undefined);
    },
  };
}
