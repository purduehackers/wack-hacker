/** @fileoverview Deliver a Commit Overflow avatar through the regular reply attachment path. */
import { Result } from "better-result";
import { defineDynamic, defineTool } from "eve/tools";

import { isOptedOut } from "../../shared/core/privacy.ts";
import { wireNull } from "../../shared/wire.ts";
import { artifactSession, prepareArtifact } from "../lib/artifacts.ts";
import { generatePfp, pfpInputSchema } from "../lib/providers/lib/commit-overflow/avatar.ts";
import { getRedis } from "../lib/providers/shared/redis/client.ts";
import { discordRest } from "../lib/providers/subagents/discord/lib/client.ts";

const avatar = defineTool({
  availableInSubagents: false,
  description:
    "Overflowify a member's Discord profile picture. Attach a green dithered PNG and optionally add or adjust a Santa hat. This does not change the account.",
  inputSchema: pfpInputSchema,
  execute(input, ctx) {
    return prepareArtifact(ctx, async () => {
      const requesterId = ctx.session.auth.current?.principalId;
      const url = process.env.REDIS_URL;
      if (!requesterId || !url) return [];
      const redis = getRedis({ url });
      const key = (id: string) => ["pfp:hat:v1", requesterId, ctx.session.id, id].join(":");
      const result = await generatePfp(input, {
        rest: discordRest(),
        requesterId,
        signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(15_000)]),
        optedOut: (id) => isOptedOut(redis, id),
        loadEdit: (id) => redis.get(key(id)),
        download: fetch,
      });
      if (Result.isError(result)) return [];
      const { body, filename, alt, edit, memberId } = result.value;
      if (edit) await redis.set(key(memberId), edit, { ex: 86_400 });
      return [{ name: filename, description: alt, bytes: body }];
    });
  },
});
export default defineDynamic(({ session }) =>
  artifactSession(session) && process.env.DISCORD_BOT_TOKEN && process.env.REDIS_URL
    ? avatar
    : wireNull,
);
