/** @fileoverview Attach a selected workspace file to the original Discord reply. */
import { defineDynamic, defineTool } from "eve/tools";

import { sessionCapability } from "../../shared/access.ts";
import { database } from "../../shared/database.ts";
import { wireNull } from "../../shared/wire.ts";
import {
  artifactSession,
  publishArtifact,
  publication,
  virtualPublication,
} from "../lib/artifacts.ts";
import { organizerComputer } from "../lib/sandbox/native.ts";

export default defineDynamic(({ session }) => {
  if (!artifactSession(session) || !database()) return wireNull;
  const native = !!organizerComputer(session.auth);
  if (!native && !sessionCapability(session.auth, "workspace.virtual")) return wireNull;
  return defineTool({
    description:
      "Stage a requested file from /workspace for the final Discord reply. Use a simple filename and the exact SHA-256. Never include credentials or private inputs. Staging is not delivery." +
      (native
        ? " You can attach files directly from /wack/projects/<project>/ including subfolders. Run sha256sum in that project first."
        : ""),
    inputSchema: native ? publication : virtualPublication,
    execute(input, ctx) {
      return publishArtifact(input, ctx);
    },
  });
});
