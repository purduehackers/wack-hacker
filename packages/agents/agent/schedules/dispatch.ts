/** Once-a-minute durable dispatcher for application-managed schedules. */

import type {
  BotSupervisorCoordinationFailed,
  InvalidBotActiveGeneration,
} from "@repo/shared/bot/generation";
import { messageOf, tagOf, Transient, UpstreamError } from "@repo/shared/errors";
import { getRedis } from "@repo/shared/redis";
import { BOT_ROUTES } from "@repo/shared/wire";
import type { ScheduledFirePayload } from "@repo/shared/wire";
import { Result } from "better-result";
import { defineSchedule } from "eve/schedules";

import { env } from "../env.ts";
import { resolveBotBaseUrl } from "../lib/bot/endpoint.ts";
import { reportSchedule } from "../lib/schedule/report.ts";
import { getScheduleStore, SCHEDULE_MAX_ATTEMPTS } from "../lib/schedule/store.ts";
import type { ClaimedSchedule, ScheduleStore, ScheduleStoreError } from "../lib/schedule/store.ts";
import {
  countAgentEvent,
  currentTraceparent,
  logAgentEvent,
  traceHeaders,
} from "../lib/telemetry.ts";

const CLAIM_LIMIT = 25;
const LEASE_FOR_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
type DeliveryError =
  | Transient
  | UpstreamError
  | BotSupervisorCoordinationFailed
  | InvalidBotActiveGeneration;
const redis = getRedis({
  url: env.REDIS_URL,
});

function desiredFire(job: ClaimedSchedule): ScheduledFirePayload {
  return {
    scheduleId: job.id,
    occurrenceId: job.occurrenceId,
    ownerId: job.ownerId,
    channelId: job.channelId,
    description: job.description,
    actionType: job.actionType,
    prompt: job.prompt,
    memberRoles: job.memberRoles,
    attemptNumber: job.attemptCount + 1,
    finalAttempt: job.attemptCount + 1 >= SCHEDULE_MAX_ATTEMPTS,
    traceparent: currentTraceparent(),
    scheduledFor: job.nextRunAt,
  };
}

async function postToBot(job: ClaimedSchedule): Promise<Result<void, DeliveryError>> {
  const botUrl = await resolveBotBaseUrl(redis, env.BOT_URL);
  if (Result.isError(botUrl)) return botUrl;
  const payload = desiredFire(job);
  const sent = await Result.tryPromise({
    try: async () => {
      const response = await fetch(new URL(BOT_ROUTES.scheduled, botUrl.value), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.BOT_INGRESS_SECRET}`,
          ...traceHeaders(payload.traceparent),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response;
    },
    catch: (cause) =>
      new Transient({ operation: "deliver scheduled occurrence", detail: messageOf(cause) }),
  });
  if (Result.isError(sent)) return sent;
  if (!sent.value.ok) {
    return Result.err(
      new UpstreamError({
        service: "bot",
        status: sent.value.status,
        detail: "scheduled occurrence was rejected",
      }),
    );
  }
  return Result.ok();
}

function settlementFailure(job: ClaimedSchedule, error: unknown): void {
  // The lease expires, so a later minute tick can recover even when the
  // database was unreachable while recording this retry.
  countAgentEvent("agent.schedule.dispatch", {
    status: "settlement_failed",
    actionType: job.actionType,
  });
  logAgentEvent(
    "schedule.dispatch.settlement_failed",
    {
      scheduleId: job.id,
      occurrenceId: job.occurrenceId,
      errorType: tagOf(error),
    },
    "error",
  );
}

async function settleFailedDelivery(
  scheduleStore: ScheduleStore,
  job: ClaimedSchedule,
  deliveryError: ScheduleStoreError | DeliveryError,
): Promise<void> {
  // Users can see the failure reason. Keep operational details in the trace.
  const settlement = await scheduleStore.fail(job, "scheduled delivery failed");
  if (Result.isError(settlement)) {
    settlementFailure(job, settlement.error);
    return;
  }

  const outcome = settlement.value;
  countAgentEvent("agent.schedule.dispatch", {
    status: outcome.terminal ? "terminal" : "retry",
    actionType: job.actionType,
    settled: outcome.settled,
  });
  logAgentEvent(
    "schedule.dispatch.failed",
    {
      scheduleId: job.id,
      occurrenceId: job.occurrenceId,
      attemptCount: outcome.attemptCount,
      terminal: outcome.terminal,
      settled: outcome.settled,
      errorType: deliveryError._tag,
    },
    outcome.terminal ? "error" : "warn",
  );
}

async function dispatchOne(scheduleStore: ScheduleStore, job: ClaimedSchedule): Promise<void> {
  const delivered = await postToBot(job);
  if (Result.isError(delivered)) {
    await settleFailedDelivery(scheduleStore, job, delivered.error);
    return;
  }

  const completion = await scheduleStore.complete(job);
  if (Result.isError(completion)) {
    await settleFailedDelivery(scheduleStore, job, completion.error);
    return;
  }

  countAgentEvent("agent.schedule.dispatch", {
    status: completion.value ? "completed" : "lease_lost",
    actionType: job.actionType,
  });
  logAgentEvent("schedule.dispatch.completed", {
    scheduleId: job.id,
    occurrenceId: job.occurrenceId,
    settled: completion.value,
  });
}

async function dispatchDue(): Promise<Result<void, ScheduleStoreError>> {
  return Result.gen(async function* () {
    const scheduleStore = yield* Result.await(getScheduleStore());
    const claimed = yield* Result.await(
      scheduleStore.claimDue({
        now: new Date(),
        limit: CLAIM_LIMIT,
        leaseForMs: LEASE_FOR_MS,
      }),
    );
    if (claimed.length > 0) countAgentEvent("agent.schedule.claimed", {}, claimed.length);
    await Promise.all(claimed.map((job) => dispatchOne(scheduleStore, job)));
    return Result.ok();
  });
}

export default defineSchedule({
  cron: "* * * * *",
  run({ waitUntil }) {
    if (!env.AGENT_MAINTENANCE_ENABLED) return;
    waitUntil(reportSchedule("dispatch", dispatchDue()));
  },
});
