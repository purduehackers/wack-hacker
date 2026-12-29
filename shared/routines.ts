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

const routine = z.enum(["unanswered-help", "project-checkin", "hack-night-reminder"]);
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

function digest(channel: ChannelPolicy, config: Plan) {
  return createHash("sha256")
    .update(JSON.stringify([channel, config]))
    .digest("hex");
}

/** Only public operations are in scope, including when an organizer asks the question. */
export function authorized(job: Occurrence, config: Plan | undefined, channel: ChannelPolicy) {
  if (!config || !config.routines.includes(job.routineId)) return false;
  const suffix = job.routineId === "unanswered-help" ? job.sourceId : localDay(job.scheduledAt);
  if (!suffix || job.occurrenceId !== [job.routineId, job.destinationId, suffix].join(":"))
    return false;
  if (config.revision !== job.policyRevision || digest(channel, config) !== job.policyHash)
    return false;
  if (job.speakerId && config.optOuts.includes(job.speakerId)) return false;
  const principal: Principal = {
    kind: "routine",
    routineId: job.routineId,
    occurrenceId: job.occurrenceId,
  };
  const capabilities = effectiveCapabilities({
    principal,
    audience: "public",
    channel,
    workflow: publicAccess,
    provider: publicAccess,
  });
  if (!publicAccess.every((entry) => capabilities.includes(entry))) return false;
  if (job.routineId === "unanswered-help")
    return !!job.sourceId && !!job.speakerId && ["help", "project"].includes(channel.environment);
  return (
    channel.initiative === "assist" &&
    !job.sourceId &&
    !job.speakerId &&
    (channel.environment === "project" ||
      (job.routineId === "hack-night-reminder" && channel.environment === "community"))
  );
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
    policyHash: digest(channel, config),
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
      policyHash: digest(channel, config),
    };
    if (authorized(job, config, channel)) pending.push(job);
  }
  return pending;
}
