import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { approvalFields } from "../lib/policy/approval-copy.ts";
import { coreToolFailure } from "../lib/policy/core-tools.ts";
import { requireScheduleMutationOwner, scheduleMutationApproval } from "../lib/schedule/owner.ts";
import { getScheduleStore } from "../lib/schedule/store.ts";
import { storedJson } from "../lib/schema.ts";
import { guardToolExecution } from "../lib/serialization.ts";

const scheduleShape = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("once"),
    runAt: z.iso.datetime({ offset: true }),
  }),
  z.strictObject({
    type: z.literal("recurring"),
    cron: z.string().trim().min(9).max(128),
    timezone: z.string().trim().min(1).max(128),
  }),
]);

// Models may send the nested schedule as JSON text. Parse it before Eve validates the input.
const schedule = storedJson(scheduleShape);

export default defineTool({
  description:
    "Schedule a prompt for this Discord destination, either once at an explicit ISO time or on a five-field cron in an IANA timezone.",
  inputSchema: z.strictObject({
    description: z.string().trim().min(1).max(256),
    prompt: z.string().trim().min(1).max(8_000),
    schedule,
    approval_subtext: approvalFields.approval_subtext.describe(
      "If useful, describe the message or future work in one short sentence. Never repeat the timing or place. Omit when redundant.",
    ),
    approval_action: approvalFields.approval_action.describe(
      "The action to take when this fires, starting with a lowercase verb. Bold the key object only. Omit location, date, time and recurrence. Discord adds these from the actual schedule.",
    ),
  }),
  approval: scheduleMutationApproval("schedule_task"),
  async execute({ description, prompt, schedule }, ctx) {
    return guardToolExecution(async () => {
      const owner = await requireScheduleMutationOwner(ctx, "schedule_task");
      if (Result.isError(owner)) return { ok: false, error: serializeError(owner.error) };
      const store = await getScheduleStore();
      if (Result.isError(store)) return coreToolFailure("Scheduler", store.error);
      const created = await (schedule.type === "once"
        ? store.value.create(owner.value, {
            type: schedule.type,
            description,
            prompt,
            runAt: new Date(schedule.runAt),
          })
        : store.value.create(owner.value, {
            type: schedule.type,
            description,
            prompt,
            cron: schedule.cron,
            timezone: schedule.timezone,
          }));
      if (Result.isError(created)) {
        return created.error._tag === "InvalidInput"
          ? { ok: false, error: serializeError(created.error) }
          : coreToolFailure("Scheduler", created.error);
      }
      return created.value;
    });
  },
});
