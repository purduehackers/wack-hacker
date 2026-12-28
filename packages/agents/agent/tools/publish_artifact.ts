import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { attachmentUrlSchema, importAttachment } from "../lib/artifacts/import-media.ts";
import { artifactIdSchema, artifactScope, publishArtifact } from "../lib/artifacts/store.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { guardToolExecution } from "../lib/serialization.ts";

export default defineDynamic((ctx) => {
  if (!isCoreToolVisible("publish_artifact", ctx.session.auth.current)) return wireNull;
  return defineTool({
    description:
      "Make a selected artifact or attached Discord image/video/document publicly accessible at a stable URL for Buffer media. Only use when the user requests public sharing or use in a social post. Files up to 8 MB; larger files need an existing stable public URL. Published files remain pinned.",
    inputSchema: z.union([
      z.strictObject({ artifactId: artifactIdSchema }),
      z.strictObject({ attachmentUrl: attachmentUrlSchema }),
    ]),
    execute: async (input, toolCtx) =>
      guardToolExecution(async () => {
        const authorization = await authorizeCoreTool("publish_artifact", toolCtx);
        if (!authorization.allowed) return authorization.output;
        const scope = artifactScope(toolCtx);
        if (Result.isError(scope)) return coreToolFailure("Artifact publication", scope.error);
        let id;
        if ("artifactId" in input) {
          id = input.artifactId;
        } else {
          const imported = await importAttachment(
            input.attachmentUrl,
            scope.value,
            toolCtx.callId,
            toolCtx.abortSignal,
          );
          if (Result.isError(imported))
            return coreToolFailure("Artifact publication", imported.error);
          id = imported.value.id;
        }
        const published = await publishArtifact(id, scope.value);
        return Result.isError(published)
          ? coreToolFailure("Artifact publication", published.error)
          : { ok: true, ...published.value };
      }),
  });
});
