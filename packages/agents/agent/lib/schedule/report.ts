import type { KnownError } from "@repo/shared/errors";
import { Result } from "better-result";

import { countAgentEvent, logAgentEvent } from "../telemetry.ts";

/** Eve ignores resolved task values, so record operational failures before waitUntil completes. */
export async function reportSchedule(
  schedule: "artifact-cleanup" | "buffer-snapshots" | "dispatch",
  task: Promise<Result<void, KnownError>>,
): Promise<void> {
  const result = await task;
  countAgentEvent("agent.schedule.tick", {
    schedule,
    status: Result.isOk(result) ? "completed" : "failed",
  });
  if (Result.isError(result)) {
    logAgentEvent("schedule.failed", { schedule, errorType: result.error._tag }, "error");
  }
}
