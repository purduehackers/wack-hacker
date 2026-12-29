import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { approvalFields } from "../lib/policy/approval-copy.ts";
import { coreToolFailure } from "../lib/policy/core-tools.ts";
import { requireScheduleMutationOwner, scheduleMutationApproval } from "../lib/schedule/owner.ts";
import { getScheduleStore } from "../lib/schedule/store.ts";
import { guardToolExecution } from "../lib/serialization.ts";

export default defineTool({
  description: "Cancel one active scheduled task owned by the current Discord user.",
  inputSchema: z.strictObject({ id: z.uuid(), ...approvalFields }),
  approval: scheduleMutationApproval("cancel_task"),
  async execute({ id }, ctx) {
    return guardToolExecution(async () => {
      const owner = await requireScheduleMutationOwner(ctx, "cancel_task");
      if (Result.isError(owner)) return { ok: false, error: serializeError(owner.error) };
      const store = await getScheduleStore();
      if (Result.isError(store)) return coreToolFailure("Scheduler", store.error);
      const cancelled = await store.value.cancel(owner.value, id);
      return Result.isError(cancelled)
        ? coreToolFailure("Scheduler", cancelled.error)
        : { cancelled: cancelled.value };
    });
  },
});
