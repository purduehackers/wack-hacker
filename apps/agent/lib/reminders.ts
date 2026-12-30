/** @fileoverview Only an approved revision can supply a post. Delivery stays in the routine ledger. */

import type { Client } from "@libsql/client";
import { Result } from "better-result";
import { Cron } from "croner";
import { z } from "zod";

import { channelPolicy, discordId, organizerDestination } from "./policy.ts";
import { plans, routineDigest } from "./routines.ts";

const grace = 15 * 60_000;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z.string().regex(/^[a-f0-9]{32}$/u);
const revision = z.int().positive().max(2_147_483_647);
const mode = z.enum(["literal", "prompt"]).exactOptional();
const once = z.strictObject({
  mode,
  type: z.literal("once"),
  runAt: z.iso.datetime({ offset: true }),
});
const recurring = z.strictObject({
  mode,
  type: z.literal("recurring"),
  cron: z
    .string()
    .trim()
    .min(9)
    .max(96)
    .regex(/^[a-zA-Z0-9*/,-]+(?: [a-zA-Z0-9*/,-]+){4}$/u),
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_+/-]+$/u),
});
const schedule = z.discriminatedUnion("type", [once, recurring]);
type Schedule = z.output<typeof schedule>;
const message = z.string().trim().min(1).max(2000);
const create = z.strictObject({ action: z.literal("create"), text: message, schedule });
const edit = z.strictObject({
  action: z.literal("edit"),
  id: identifier,
  revision,
  text: message,
  schedule,
});
const cancel = z.strictObject({ action: z.literal("cancel"), id: identifier, revision });
export const reminderChange = z.discriminatedUnion("action", [create, edit, cancel]);
export const reminderInput = z.discriminatedUnion("action", [
  create,
  edit,
  cancel,
  z.strictObject({ action: z.literal("list") }),
]);
export type ReminderChange = z.output<typeof reminderChange>;

const scope = z.strictObject({
  bot: discordId,
  owner: discordId,
  parent: discordId,
  policyHash: digest,
});
export type ReminderScope = z.output<typeof scope>;
const stored = z.object({
  reminder_id: identifier,
  revision,
  owner_id: discordId,
  parent_id: discordId,
  policy_hash: digest,
  approved_at: z.int().nonnegative(),
  message: z.string(),
  schedule: z.string(),
  last_delivery: z.string().nullish(),
});
type Stored = z.output<typeof stored>;

/** A schedule cannot follow its owner to a new channel or outlive its approved policy. */
export function reminderScope(owner: string, parent: string) {
  const config = plans()[parent];
  const policy = channelPolicy(parent);
  const allowed =
    config?.routines.includes("reminder") &&
    !config.optOuts.includes(owner) &&
    organizerDestination(parent) &&
    policy.environment === "organizer" &&
    policy.initiative === "assist" &&
    policy.dailyBudget > 0 &&
    policy.capabilities.includes("organization.read") &&
    policy.capabilities.includes("organization.write") &&
    policy.capabilities.includes("public.read") &&
    policy.capabilities.includes("public.create");
  return scope.safeParse(
    allowed &&
      config && {
        bot: process.env.DISCORD_BOT_CLIENT_ID,
        owner,
        parent,
        policyHash: routineDigest(policy, config),
      },
  ).data;
}

function active(target: ReminderScope) {
  const current = reminderScope(target.owner, target.parent);
  return current?.bot === target.bot && current.policyHash === target.policyHash;
}

function calendar(spec: z.output<typeof recurring>) {
  return new Cron(spec.cron, { timezone: spec.timezone, mode: "5-part", paused: true });
}

/** Enforce a future run even when the owner approves after the requested time. */
export function nextReminder(spec: Schedule, now: number) {
  const result = Result.try(() =>
    spec.type === "once"
      ? Date.parse(spec.runAt)
      : calendar(spec).nextRun(new Date(now))?.getTime(),
  );
  return z
    .int()
    .gt(now)
    .safeParse(Result.isOk(result) && result.value).data;
}

function decode(raw: string) {
  const decoded = Result.try((): unknown => JSON.parse(raw));
  return schedule.safeParse(Result.isOk(decoded) && decoded.value).data;
}

/** The same approval can only insert the same revision with the same owner, destination and content. */
export async function saveReminder(
  db: Client,
  target: ReminderScope,
  change: ReminderChange,
  actionId: string,
  now: number,
) {
  const parsed = reminderChange.safeParse(change).data;
  let receipt: Awaited<ReturnType<typeof insert>>;
  if (
    parsed &&
    (parsed.action === "create" || parsed.revision < 2_147_483_647) &&
    digest.safeParse(actionId).success &&
    active(target)
  ) {
    const timing = parsed.action === "cancel" ? undefined : parsed.schedule;
    if (!timing || nextReminder(timing, now))
      receipt = await insert(db, target, parsed, actionId, now);
  }
  return receipt;
}

async function insert(
  db: Client,
  target: ReminderScope,
  parsed: ReminderChange,
  actionId: string,
  now: number,
) {
  const id = parsed.action === "create" ? actionId.slice(0, 32) : parsed.id;
  const previous = parsed.action === "create" ? 0 : parsed.revision;
  const number = previous + 1;
  const timing = parsed.action === "cancel" ? undefined : parsed.schedule;

  const params = [
    target.bot,
    id,
    number,
    target.parent,
    target.owner,
    target.policyHash,
    actionId,
    parsed.action === "cancel" ? "" : parsed.text,
    timing ? JSON.stringify(timing) : "",
  ];
  const results = await db.batch(
    [
      {
        sql: `INSERT INTO reminder_versions
        (bot_id,reminder_id,revision,parent_id,owner_id,policy_hash,action_id,message,schedule,approved_at,once_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,NULLIF(?,0)
      WHERE ?=0 OR EXISTS (SELECT 1 FROM reminder_versions
          WHERE bot_id=? AND reminder_id=? AND revision=? AND parent_id=? AND owner_id=? AND message<>'')
      ON CONFLICT DO NOTHING`,
        args: [
          ...params,
          now,
          timing?.type === "once" ? Date.parse(timing.runAt) : 0,
          previous,
          target.bot,
          id,
          previous,
          target.parent,
          target.owner,
        ],
      },
      {
        sql: `SELECT reminder_id AS id, revision FROM reminder_versions WHERE bot_id=? AND reminder_id=? AND revision=? AND parent_id=?
         AND owner_id=? AND policy_hash=? AND action_id=? AND message=? AND schedule=?`,
        args: params,
      },
    ],
    "write",
  );
  return z.object({ id: identifier, revision }).safeParse(results[1]?.rows[0]).data;
}

const latest = `NOT EXISTS (SELECT 1 FROM reminder_versions newer
  WHERE newer.bot_id=v.bot_id AND newer.reminder_id=v.reminder_id AND newer.revision>v.revision)`;

/** Recover a committed revision after a crash before the dispatcher recorded its receipt. */
export async function recoverReminders(db: Client, bot: string, now: number) {
  const recovered = await db.execute({
    sql: `UPDATE action_records AS a
      SET status='confirmed', provider_receipt=v.reminder_id||':'||v.revision, updated_at=?
      FROM reminder_versions v
      WHERE v.bot_id=? AND v.action_id=a.id AND v.owner_id=a.principal_id AND v.parent_id=a.destination
        AND v.revision=a.revision+1 AND a.approver_id=a.principal_id
        AND a.status='unknown' AND a.provider='reminders' AND a.tool='reminder' AND a.risk='communication'`,
    args: [now, bot],
  });
  return recovered.rowsAffected;
}

function summary(version: Stored, target: ReminderScope, now: number) {
  const timing = decode(version.schedule);
  const next =
    timing?.type === "once" ? Date.parse(timing.runAt) : timing && nextReminder(timing, now);
  const status = !version.message
    ? "cancelled"
    : target.policyHash !== version.policy_hash
      ? "policy-changed"
      : timing?.type === "once" && version.last_delivery === "completed"
        ? "completed"
        : !next || now >= next + grace
          ? "expired"
          : "active";
  return {
    id: version.reminder_id,
    revision: version.revision,
    text: version.message,
    schedule: timing,
    status,
    nextRunAt: status === "active" ? next : undefined,
    lastDelivery: version.last_delivery ?? undefined,
  };
}

/** An approval confirms the schedule. Only a Discord receipt confirms a delivery. */
export async function listReminders(db: Client, target: ReminderScope, now: number, id = "") {
  if (!active(target)) return [];
  const entries = await db.execute({
    sql: `SELECT v.*, (SELECT phase FROM routine_occurrences r WHERE r.bot_id=v.bot_id
      AND r.occurrence_id GLOB 'reminder:'||v.parent_id||':'||v.reminder_id||':'||v.revision||':*'
      ORDER BY r.scheduled_at DESC LIMIT 1) AS last_delivery
      FROM reminder_versions v WHERE bot_id=? AND owner_id=? AND parent_id=?
      AND (?='' OR reminder_id=?) AND ${latest}
      ORDER BY approved_at DESC, reminder_id LIMIT 50`,
    args: [target.bot, target.owner, target.parent, id, id],
  });
  return entries.rows.flatMap((record) => {
    const version = stored.safeParse(record).data;
    return version ? [summary(version, target, now)] : [];
  });
}

function due(bot: string, version: Stored, now: number) {
  const current = reminderScope(version.owner_id, version.parent_id);
  if (
    !current ||
    current.bot !== bot ||
    current.policyHash !== version.policy_hash ||
    !message.safeParse(version.message).success
  )
    return [];
  const timing = decode(version.schedule);
  if (!timing) return [];
  const planned = Result.try(() =>
    timing.type === "once"
      ? Date.parse(timing.runAt)
      : calendar(timing)
          .previousRuns(1, new Date(now - (now % 60_000) + 1000))[0]
          ?.getTime(),
  );
  if (Result.isError(planned)) return [];
  const at = planned.value;
  if (!at || at <= version.approved_at || at > now || at + grace <= now) return [];
  return [
    {
      key: [version.reminder_id, version.revision, at].join(":"),
      destinationId: version.parent_id,
      scheduledAt: at,
      speakerId: version.owner_id,
    },
  ];
}

/** A missed tick can recover the latest occurrence inside the delivery window. */
export async function dueReminders(db: Client, bot: string, now: number) {
  const entries = await db.execute({
    sql: `SELECT * FROM reminder_versions v WHERE bot_id=? AND message<>''
      AND (once_at IS NULL OR once_at>? AND once_at<=?) AND ${latest}`,
    args: [bot, now - grace, now],
  });
  return entries.rows.flatMap((entry) => {
    const version = stored.safeParse(entry).data;
    return version ? due(bot, version, now) : [];
  });
}

/** Rebuild the exact key after each wait. Cancellation and edits retire previously queued occurrences. */
export async function reminderContent(db: Client, bot: string, key: string, now: number) {
  const id = identifier.safeParse(key.split(":")[0]).data;
  const result =
    id &&
    (await db.execute({
      sql: "SELECT * FROM reminder_versions WHERE bot_id=? AND reminder_id=? ORDER BY revision DESC LIMIT 1",
      args: [bot, id],
    }));
  const version = stored.safeParse(result && result.rows[0]).data;
  const job = version && due(bot, version, now).find((item) => item.key === key);
  return (
    job &&
    version && {
      ...job,
      text: version.message,
      ...(decode(version.schedule)?.mode === "prompt" && { prompt: true }),
    }
  );
}
