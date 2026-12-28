import { wireNull } from "@repo/shared/json";
import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";

import { env } from "../env.ts";
import { artifactScope, attachArtifacts, saveArtifact } from "../lib/artifacts/store.ts";
import { generatePfp, pfpInputSchema } from "../lib/commit-overflow/avatar.ts";
import { authorizeCoreTool, coreToolFailure, isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { guardToolExecution } from "../lib/serialization.ts";
import { discordRest } from "../subagents/discord/lib/client.ts";

export default defineDynamic((ctx) => {
  if (!isCoreToolVisible("commit_overflow_pfp", ctx.session.auth.current)) return wireNull;
  return defineTool({
    description:
      "Overflowify a Purdue Hackers member's Discord profile picture. Attach a 512×512 green Atkinson-dithered PNG to this reply, optionally with an automatically placed Santa hat. Does not change their account. Move, rotate or resize the saved hat with relative changes. Returns totals relative to automatic placement. Use freshHat only when starting a new PFP with adjustments.",
    inputSchema: pfpInputSchema,
    execute: async (input, toolCtx) =>
      guardToolExecution(async () => {
        const authorization = await authorizeCoreTool("commit_overflow_pfp", toolCtx);
        if (!authorization.allowed) return authorization.output;
        const failure = (cause: unknown) =>
          coreToolFailure("Commit Overflow profile picture", cause);
        const scope = artifactScope(toolCtx);
        if (Result.isError(scope)) return failure(scope.error);
        const client = Result.try(() => getRedis({ url: env.REDIS_URL }));
        if (Result.isError(client)) return failure(client.error.cause);
        const redis = client.value;
        const editKey = (memberId: string) =>
          `pfp:hat:v1:${scope.value.ownerId}:${scope.value.scopeId}:${memberId}`;
        const picture = await generatePfp(input, {
          rest: discordRest(),
          requesterId: authorization.principal.userId,
          signal: AbortSignal.any([toolCtx.abortSignal, AbortSignal.timeout(15_000)]),
          optedOut: (id) => isOptedOut(redis, id),
          loadEdit: (id) => redis.get(editKey(id)),
          download: fetch,
        });
        if (Result.isError(picture)) {
          if (picture.error._tag === "InvalidInput") {
            return { ok: false, error: picture.error.issues[0] ?? picture.error.message };
          }
          return failure(picture.error);
        }
        const { body, filename, alt, edit, memberId, ...result } = picture.value;
        const saved = await saveArtifact(scope.value, {
          key: toolCtx.callId,
          kind: "commit-overflow-pfp",
          filename,
          mediaType: "image/png",
          body,
          metadata: { alt },
        });
        if (Result.isError(saved)) return failure(saved.error);
        const attached = await attachArtifacts([saved.value.id], scope.value);
        if (Result.isError(attached)) return failure(attached.error);
        if (edit) {
          const stored = await Result.tryPromise(() =>
            redis.set(editKey(memberId), edit, { ex: 24 * 60 * 60 }),
          );
          if (Result.isError(stored)) return failure(stored.error.cause);
        }
        return { ok: true, ...result, filename, delivery: "Attached to the final Discord reply" };
      }),
  });
});
