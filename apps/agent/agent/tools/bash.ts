import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { workspaceConfig } from "../../lib/database.ts";
import { wireNull } from "../../lib/wire.ts";
import { canDiscoverDurableWorkspace } from "../lib/sandbox/access.ts";
import { executeBash } from "../lib/sandbox/executeBash.ts";

const durableBash = defineWorkflowTool({
  description:
    "Run shell, curl, jq, Python or JavaScript in a virtual workspace with public internet access. Files persist between calls. Each call starts a fresh shell with a 10-second limit. Native processes and background jobs are unavailable.",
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
