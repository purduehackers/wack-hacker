/** @fileoverview Attach a selected workspace file to the original Discord reply. */
import { defineDynamic, defineTool } from "eve/tools";

import { sessionCapability } from "../../shared/access.ts";
import { database } from "../../shared/database.ts";
import { wireNull } from "../../shared/wire.ts";
import { artifactSession, prepareArtifact, publication, workspaceFiles } from "../lib/artifacts.ts";

const tool = defineTool({
  availableInSubagents: false,
  description:
    "Stage a specifically requested file from this session’s /workspace for attachment to the final Discord reply. Get its exact SHA-256 with bash first. Use a simple filename. Never include credentials or private inputs. No public URL is created. A staged file is still awaiting Discord delivery.",
  inputSchema: publication,
  execute(input, ctx) {
    return prepareArtifact(ctx, (db) => workspaceFiles(input, ctx.session.id, db));
  },
});
export default defineDynamic(({ session }) =>
  artifactSession(session) && sessionCapability(session.auth, "workspace.virtual") && database()
    ? tool
    : wireNull,
);
