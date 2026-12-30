import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { workspaceConfig } from "../../lib/database.ts";
import { wireNull } from "../../lib/wire.ts";
import { canDiscoverDurableWorkspace } from "../lib/sandbox/access.ts";
import { executeBash } from "../lib/sandbox/executeBash.ts";

const durableBash = defineWorkflowTool({
  description:
    "Run shell, jq, Python or JavaScript in an isolated workspace. Files persist between calls. Each call starts a fresh shell with a 10-second limit. Network access, native processes and background jobs are unavailable. Inspect files before repeating a command with an uncertain outcome.",
  inputSchema: z.strictObject({ command: z.string().min(1).max(65_536) }),
  execute: executeBash,
});

export default defineDynamic((ctx) =>
  !ctx.session.schedule &&
  !ctx.session.parent &&
  canDiscoverDurableWorkspace(ctx.session.auth) &&
  workspaceConfig().success
    ? durableBash
    : wireNull,
);
