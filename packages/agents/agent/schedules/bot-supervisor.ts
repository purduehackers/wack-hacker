/**
 * Reconcile the Discord gateway sandbox every five minutes.
 * The supervisor holds a Redis lease during rotation and publishes only a healthy replacement.
 */

import { getRedis } from "@repo/shared/redis";
import { Result } from "better-result";
import { defineSchedule } from "eve/schedules";

import { env } from "../env.ts";
import { botSupervisionConfig } from "../lib/bot/supervisor-config.ts";
import { createBotSandboxSupervisor } from "../lib/bot/supervisor.ts";
import { countAgentEvent, logAgentEvent } from "../lib/telemetry.ts";

async function reconcileBotSandbox(): Promise<void> {
  // Check credentials here so a missing bot secret only affects this schedule.
  const outcome = await botSupervisionConfig(env).andThenAsync((config) => {
    const redis = getRedis({ url: env.REDIS_URL });
    return createBotSandboxSupervisor({ redis, ...config }).ensure();
  });
  if (Result.isError(outcome)) {
    countAgentEvent("agent.bot_sandbox.ensure", { status: "failed" });
    logAgentEvent(
      "bot.sandbox.ensure",
      { status: "failed", error: outcome.error._tag, message: outcome.error.message },
      "error",
    );
    return;
  }

  const { status, active } = outcome.value;
  countAgentEvent("agent.bot_sandbox.ensure", { status });
  logAgentEvent("bot.sandbox.ensure", {
    status,
    sandboxName: active.sandboxName,
    generation: active.generation,
    image: active.image,
    expiresAt: active.expiresAt,
  });
}

export default defineSchedule({
  cron: "*/5 * * * *",
  run({ waitUntil }) {
    if (env.BOT_SANDBOX_ENABLED) waitUntil(reconcileBotSandbox());
  },
});
