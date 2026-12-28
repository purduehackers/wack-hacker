import type { ConversationStore } from "@repo/shared/conversations";
import { Result } from "better-result";
import { z } from "zod";

import type { createExecutionBridge } from "../discord/execution-bridge.ts";
import { artifactBytes, artifactForScope, artifactIdSchema } from "./store.ts";

const requestSchema = z.strictObject({ id: artifactIdSchema, dispatchId: z.uuid() });

function unavailable() {
  return Response.json({ error: "Artifact unavailable" }, { status: 503 });
}

/** Called only after the channel verifies the bot's ingress credential. */
export async function artifactDownload(
  request: Request,
  store: ConversationStore,
  authorize: ReturnType<typeof createExecutionBridge>["guardArtifact"],
): Promise<Response> {
  const payload = await Result.tryPromise(() => request.json());
  const parsed = requestSchema.safeParse(payload.unwrapOr(undefined));
  if (!parsed.success) return Response.json({ error: "Invalid artifact request" }, { status: 400 });
  const target = await store.renders.target(parsed.data.dispatchId);
  if (Result.isError(target) || target.value?.dispatchId !== parsed.data.dispatchId)
    return Response.json({ error: "Unknown delivery" }, { status: 404 });
  const decision = await authorize(request, target.value.dispatchId, target.value.continuationKey);
  if (Result.isError(decision))
    return Response.json({ error: decision.error.message }, { status: decision.error.status });
  const row = await artifactForScope(parsed.data.id, {
    ownerId: target.value.requesterUserId,
    scopeId: target.value.channelId,
  });
  if (Result.isError(row)) return unavailable();
  if (row.value.dispatchId !== parsed.data.dispatchId || !row.value.visible)
    return Response.json({ error: "Artifact is not part of this delivery" }, { status: 404 });
  const body = await artifactBytes(row.value);
  if (Result.isError(body)) return unavailable();
  const response = Result.try(
    () =>
      new Response(body.value, {
        headers: {
          "Content-Type": row.value.mediaType,
          "Content-Length": String(body.value.length),
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      }),
  );
  return Result.isError(response) ? unavailable() : response.value;
}
