import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { readVercelStream } from "../../streams.ts";

const pathId = z.string().regex(/^[A-Za-z0-9_-]+$/u);

export const get_sandbox_command_logs = defineTool({
  description: "Fetch stdout/stderr of a sandbox command.",
  access: { risk: "read" },
  input: z.strictObject({
    sandbox_id: pathId,
    command_id: pathId,
  }),
  execute: (input) => readVercelStream({ kind: "logs", ...input }),
});
