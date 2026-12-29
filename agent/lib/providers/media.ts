/** @fileoverview Resolve the requester's actual upload after approval. Never accept a signed URL from the model. */
import { Result } from "better-result";
import { z } from "zod";

import { discordRead } from "../../../shared/access.ts";
import { discordId } from "../../../shared/discord-ids.ts";
import { importAttachment, attachmentUrlSchema } from "./lib/artifacts/import-media.ts";
import {
  artifactForScope,
  artifactIdSchema,
  artifactScope,
  publishArtifact,
} from "./lib/artifacts/store.ts";
import { defineDomainTool } from "./lib/policy/domain-tools.ts";

const message = z.object({
  id: discordId,
  author: z.object({ id: discordId }),
  attachments: z.array(z.object({ url: attachmentUrlSchema })),
});
export const publishMedia = defineDomainTool({
  description:
    "Make a specific uploaded media file public at a stable URL, for example for Buffer. Use only on explicit request. Select a one-based attachment number in this request or a prior media artifact ID.",
  requires: [
    "ARTIFACT_PUBLIC_READ_WRITE_TOKEN",
    "ARTIFACT_READ_WRITE_TOKEN",
    "TURSO_DATABASE_URL",
    "DISCORD_BOT_TOKEN",
  ],
  access: { risk: "write", confirm: "self" },
  input: z.union([
    z.strictObject({ attachment: z.int().min(1).max(10) }),
    z.strictObject({ artifactId: artifactIdSchema }),
  ]),
  async execute(input, ctx) {
    const scope = artifactScope(ctx);
    const failed = { ok: false };
    if (Result.isError(scope) || ctx.abortSignal.aborted) return failed;
    let id;
    if ("artifactId" in input) {
      const row = await artifactForScope(input.artifactId, scope.value);
      if (Result.isError(row) || row.value.kind === "dataset") return failed;
      id = row.value.id;
    } else {
      const channel = discordId.safeParse(ctx.session.turn.metadata?.channel).data;
      if (!channel) return failed;
      const item = message.safeParse(
        await discordRead("/channels/" + channel + "/messages/" + scope.value.dispatchId),
      ).data;
      const url = item?.attachments[input.attachment - 1]?.url;
      if (
        !item ||
        item.id !== scope.value.dispatchId ||
        item.author.id !== scope.value.ownerId ||
        !url
      )
        return failed;
      const saved = await importAttachment(url, scope.value, ctx.callId, ctx.abortSignal);
      if (Result.isError(saved)) return failed;
      id = saved.value.id;
    }
    if (ctx.abortSignal.aborted) return failed;
    const published = await publishArtifact(id, scope.value);
    return Result.isError(published) ? failed : { ok: true, url: published.value.url };
  },
});
