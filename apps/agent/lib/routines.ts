/** @fileoverview Both Eve and the Discord writer derive the same narrowly scoped schedule from configuration. */

import { createHash } from "node:crypto";

import { Result } from "better-result";
import { z } from "zod";

import {
  channelPolicy,
  discordId,
  effectiveCapabilities,
  type ChannelPolicy,
  type Principal,
} from "./policy.ts";

const trigger = z.enum(["provider-event", "commitment-due", "reminder"]);
const routine = z.enum([
  "unanswered-help",
  "project-checkin",
  "hack-night-reminder",
  ...trigger.options,
]);
const plan = z.strictObject({
  revision: z.int().positive(),
  routines: z.array(routine).refine((names) => names.length === new Set(names).size),
  optOuts: z.array(discordId).default([]),
});

export const occurrence = z.object({
  routineId: routine,
  occurrenceId: z.string().min(1).max(128),
  destinationId: discordId,
  scheduledAt: z.int().nonnegative(),
  expiresAt: z.int().positive(),
  policyRevision: z.int().positive(),
  policyHash: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceId: discordId.optional(),
  speakerId: discordId.optional(),
});
export type Occurrence = z.output<typeof occurrence>;
type Plan = z.output<typeof plan>;
const reviewed = z.record(discordId, plan);
const timeZone = "America/Indiana/Indianapolis";
const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone,
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const publicAccess = ["public.read", "public.create"] as const;
const evening = 18;
const windowMs = 15 * 60_000;
export const quietMs = 90_000;
const helpWindowMs = 10 * 60_000;

/** Disabled or malformed configurations must never authorize a new occurrence. */
export function plans(raw = process.env.WACK_ROUTINES): z.output<typeof reviewed> {
  if (!raw) return {};
  const decoded = Result.try((): unknown => JSON.parse(raw));
  return Result.isOk(decoded) ? (reviewed.safeParse(decoded.value).data ?? {}) : {};
}

/** Budgets reset at local midnight even on days with a clock change. */
export function localDay(now: number) {
  const parts = calendar.formatToParts(now);
  return ["year", "month", "day"]
    .map((field) => parts.find(({ type }) => type === field)?.value)
    .join("-");
}

/** Bind approved jobs to every channel and routine setting, including opt-outs. */
export function routineDigest(channel: ChannelPolicy, config: Plan) {
  const { environment, initiative, memory, cooldownSeconds, dailyBudget } = channel;
  const { revision, routines, optOuts } = config;
  return createHash("sha256")
    .update(
      JSON.stringify([
        {
          environment,
          initiative,
          memory,
          ...(channel.projectScope && { projectScope: channel.projectScope }),
          cooldownSeconds,
          dailyBudget,
        } satisfies ChannelPolicy,
        { revision, routines, optOuts } satisfies Plan,
      ]),
    )
    .digest("hex");
}

type Trigger = z.output<typeof trigger>;
interface Signal {
  destinationId: string;
  scheduledAt: number;
  key: string;
  speakerId?: string;
  sourceId?: string;
}

const duration = {
  "provider-event": helpWindowMs,
  "commitment-due": 30 * 60_000,
  reminder: windowMs,
};

/** The event key stays opaque. Only a fresh source read can supply the message or thread. */
export function triggerKey(job: Occurrence) {
  const prefix = job.routineId + ":" + job.destinationId + ":";
  const key = job.occurrenceId.slice(prefix.length);
  const pattern =
    job.routineId === "provider-event" ? /^[a-f0-9]{16,48}$/u : /^[a-zA-Z0-9:-]{1,70}$/u;
  return z
    .string()
    .regex(pattern)
    .refine(() => trigger.safeParse(job.routineId).success && job.occurrenceId.startsWith(prefix))
    .safeParse(key).data;
}

/** Replacements, edits and cancellations never inherit the old approval. */
export function triggerMatches(job: Occurrence, signal: Signal | undefined) {
  return (
    !!signal &&
    job.destinationId === signal.destinationId &&
    job.scheduledAt === signal.scheduledAt &&
    job.speakerId === signal.speakerId &&
    job.sourceId === signal.sourceId &&
    triggerKey(job) === signal.key
  );
}

function eligibleTrigger(kind: Trigger, job: Occurrence, channel: ChannelPolicy) {
  if (
    !triggerKey(job) ||
    job.expiresAt !== job.scheduledAt + duration[kind] ||
    (job.sourceId && kind !== "provider-event")
  )
    return false;
  if (kind === "reminder") return !!job.speakerId;
  if (channel.initiative !== "assist") return false;
  return kind === "provider-event"
    ? !job.speakerId
    : !!job.speakerId && channel.memory !== "ephemeral";
}

/** An explicit reminder uses the owner's approval, independently of unsolicited participation. */
export function reminderPlan(config?: Plan): Plan {
  return {
    revision: config?.revision ?? 1,
    routines: ["reminder"],
    optOuts: config?.optOuts ?? [],
  };
}

/** Explicit reminders follow the approved schedule revision and notification preferences. */
export function reminderDigest(config: Plan) {
  return createHash("sha256")
    .update(JSON.stringify(reminderPlan(config)))
    .digest("hex");
}

/** Routines act as themselves. An approved post stays in its configured audience. */
export function authorized(job: Occurrence, config: Plan | undefined, channel: ChannelPolicy) {
  if (job.routineId === "reminder") config = reminderPlan(config);
  if (!config || !config.routines.includes(job.routineId)) return false;
  const digest =
    job.routineId === "reminder" ? reminderDigest(config) : routineDigest(channel, config);
  if (config.revision !== job.policyRevision || digest !== job.policyHash) return false;
  if (job.speakerId && config.optOuts.includes(job.speakerId)) return false;
  if (job.routineId === "reminder") return eligibleTrigger("reminder", job, channel);
  if (!["suggest", "assist"].includes(channel.initiative) || channel.dailyBudget <= 0) return false;
  const principal: Principal = {
    kind: "routine",
    routineId: job.routineId,
    occurrenceId: job.occurrenceId,
  };
  const capabilities = effectiveCapabilities({
    principal,
    workflow: publicAccess,
    provider: publicAccess,
  });
  if (!publicAccess.every((entry) => capabilities.includes(entry))) return false;
  const event = trigger.safeParse(job.routineId).data;
  if (event) return eligibleTrigger(event, job, channel);
  const suffix = job.routineId === "unanswered-help" ? job.sourceId : localDay(job.scheduledAt);
  if (!suffix || job.occurrenceId !== [job.routineId, job.destinationId, suffix].join(":"))
    return false;
  if (job.routineId === "unanswered-help") return !!job.sourceId && !!job.speakerId;
  return channel.initiative === "assist" && !job.sourceId && !job.speakerId;
}

/** Pin the source revision and the complete policy before the first durable claim. */
export function triggered(
  kind: Trigger,
  signal: Signal,
  config: Plan | undefined,
  channel: ChannelPolicy,
) {
  if (kind === "reminder") config = reminderPlan(config);
  const { destinationId, scheduledAt, key, speakerId, sourceId } = signal;
  return occurrence
    .refine((job) => authorized(job, config, channel))
    .safeParse({
      routineId: kind,
      occurrenceId: [kind, destinationId, key].join(":"),
      destinationId,
      scheduledAt,
      expiresAt: scheduledAt + duration[kind],
      policyRevision: config?.revision,
      policyHash:
        config && (kind === "reminder" ? reminderDigest(config) : routineDigest(channel, config)),
      speakerId,
      sourceId,
    }).data;
}

/** Retain only the coordinates needed to check the original question after the quiet period. */
export function deferHelp(
  input: { destinationId: string; sourceId: string; speakerId: string; at: number },
  config: Plan | undefined,
  channel: ChannelPolicy,
): Occurrence[] {
  if (!config) return [];
  const { destinationId, sourceId, speakerId, at } = input;
  const job: Occurrence = {
    routineId: "unanswered-help",
    occurrenceId: "unanswered-help:" + destinationId + ":" + sourceId,
    destinationId,
    sourceId,
    speakerId,
    scheduledAt: at + quietMs,
    expiresAt: at + helpWindowMs,
    policyRevision: config.revision,
    policyHash: routineDigest(channel, config),
  };
  return authorized(job, config, channel) ? [job] : [];
}

/** Missed ticks may enqueue within the same short window. The original local date pins the identity. */
export function scheduled(now: number, configured = plans(), policy = channelPolicy): Occurrence[] {
  const entries = clock.formatToParts(now);
  const part = (name: string) => entries.find(({ type }) => type === name)?.value;
  if (Number(part("hour")) !== evening || Number(part("minute")) >= 15) return [];
  const day = part("weekday");
  if (day !== "Mon" && day !== "Fri") return [];
  const routineId = day === "Mon" ? "project-checkin" : "hack-night-reminder";
  const scheduledAt = now - (now % 3_600_000);
  const pending: Occurrence[] = [];
  for (const [destinationId, config] of Object.entries(configured)) {
    const channel = policy(destinationId);
    const job: Occurrence = {
      routineId,
      destinationId,
      scheduledAt,
      occurrenceId: routineId + ":" + destinationId + ":" + localDay(now),
      expiresAt: scheduledAt + windowMs,
      policyRevision: config.revision,
      policyHash: routineDigest(channel, config),
    };
    if (authorized(job, config, channel)) pending.push(job);
  }
  return pending;
}
