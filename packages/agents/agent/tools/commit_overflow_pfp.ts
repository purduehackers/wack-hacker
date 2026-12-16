import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import { defineDynamic, defineTool } from "eve/tools";

import { env } from "../env.ts";
import { artifactScope, attachArtifacts, saveArtifact } from "../lib/artifacts/store.ts";
import { generatePfp, pfpInputSchema } from "../lib/commit-overflow/avatar.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { guardToolExecution } from "../lib/serialization.ts";
import { discordRest } from "../subagents/discord/lib/client.ts";

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      if (!isCoreToolVisible("commit_overflow_pfp", ctx.session.auth.current)) return undefined;
      return defineTool({
        description:
          "Overflowify a Purdue Hackers member's Discord profile picture. Attach a 512×512 green Atkinson-dithered PNG to this reply, optionally with an automatically placed Santa hat. Does not change their account. Move, rotate or resize the saved hat with relative changes. Returns totals relative to automatic placement. Use freshHat only when starting a new PFP with adjustments.",
        inputSchema: pfpInputSchema,
        execute: async (input, toolCtx) =>
          guardToolExecution(async () => {
            const authorization = await authorizeCoreTool("commit_overflow_pfp", toolCtx);
            if (!authorization.allowed) return authorization.output;
            try {
              const scope = artifactScope(toolCtx);
              const redis = getRedis({ url: env.REDIS_URL });
              const editKey = (memberId: string) =>
                `pfp:hat:v1:${scope.ownerId}:${scope.scopeId}:${memberId}`;
              const picture = await generatePfp(input, {
                rest: discordRest(),
                requesterId: authorization.principal.userId,
                signal: AbortSignal.any([toolCtx.abortSignal, AbortSignal.timeout(15_000)]),
                optedOut: (id) => isOptedOut(redis, id),
                loadEdit: (id) => redis.get(editKey(id)),
                download: fetch,
              });
              if (!picture.ok) return picture;
              const { body, filename, alt, edit, memberId, ...result } = picture;
              const saved = await saveArtifact(scope, {
                key: toolCtx.callId,
                kind: "commit-overflow-pfp",
                filename,
                mediaType: "image/png",
                body,
                metadata: { alt },
              });
              await attachArtifacts([saved.id], scope);
              if (edit) await redis.set(editKey(memberId), edit, { ex: 24 * 60 * 60 });
              return { ...result, filename, delivery: "Attached to the final Discord reply" };
            } catch (cause) {
              return coreToolFailure("Commit Overflow profile picture", cause);
            }
          }),
      });
    },
  },
});
