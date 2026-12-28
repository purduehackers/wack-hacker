import { serializeError } from "@repo/shared/errors";
import { Result } from "better-result";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { coreToolFailure } from "../lib/policy/core-tools.ts";
import { requireScheduleOwner } from "../lib/schedule/owner.ts";
import { getScheduleStore } from "../lib/schedule/store.ts";
import { guardToolExecution } from "../lib/serialization.ts";

export default defineTool({
  description: "List scheduled tasks owned by the current Discord user and their latest status.",
  inputSchema: z.strictObject({}),
  async execute(_input, ctx) {
    return guardToolExecution(async () => {
      const owner = requireScheduleOwner(ctx);
      if (Result.isError(owner)) return { ok: false, error: serializeError(owner.error) };
      const store = await getScheduleStore();
      if (Result.isError(store)) return coreToolFailure("Scheduler", store.error);
      const tasks = await store.value.list(owner.value);
      return Result.isError(tasks) ? coreToolFailure("Scheduler", tasks.error) : tasks.value;
    });
  },
});
