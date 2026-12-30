import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { z } from "zod";

import { workspaceConfig } from "../../lib/database.ts";
import { wireNull } from "../../lib/wire.ts";
import { canDiscoverDurableWorkspace } from "../lib/sandbox/access.ts";
import { executeWriteFile } from "../lib/sandbox/executeWriteFile.ts";

const durableWrite = defineWorkflowTool({
  description:
    "Write the full UTF-8 content of a workspace file. Read the file and run sha256sum with bash before replacing it. Supply that hash as expectedSha256 or use missing to create a new file. A mismatch leaves the file unchanged.",
  inputSchema: z.strictObject({
    filePath: z.string().min(1).max(1024),
    content: z.string().max(3 * 1024 * 1024),
    expectedSha256: z.union([z.literal("missing"), z.string().regex(/^[a-f0-9]{64}$/u)]),
  }),
  execute: executeWriteFile,
});

export default defineDynamic((ctx) =>
  !ctx.session.schedule &&
  !ctx.session.parent &&
  canDiscoverDurableWorkspace(ctx.session.auth) &&
  workspaceConfig().success
    ? durableWrite
    : wireNull,
);
