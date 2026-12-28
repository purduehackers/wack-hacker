/**
 * The bot follows the parent's stream to find the child's session in child.opened.
 * Use Eve's request timestamp so the bot can see a child that starts before this hook runs.
 */
import { createConversationStore } from "@repo/shared/conversations";
import { getRedis } from "@repo/shared/redis";
import { Result } from "better-result";
import { defineHook, type HookContext } from "eve/hooks";
import { z } from "zod";

import { env } from "../env.ts";
import { countAgentEvent } from "../lib/telemetry.ts";

const conversations = createConversationStore({ redis: getRedis({ url: env.REDIS_URL }) });
const dispatchIdSchema = z.string().trim().min(1);

async function updateDelegation(
  ctx: HookContext,
  update: (dispatchId: string) => Promise<void>,
): Promise<void> {
  const dispatch = dispatchIdSchema.safeParse(
    ctx.session.auth.current?.attributes["discordDispatchId"],
  );
  if (!dispatch.success) return;
  const result = await Result.tryPromise(() => update(dispatch.data));
  if (Result.isError(result)) countAgentEvent("agent.delegation_marker", { status: "unavailable" });
}

export default defineHook({
  events: {
    async "call.requested"(event, ctx) {
      const { capability, callId } = event.data;
      if (capability.kind !== "agent") return;
      await updateDelegation(ctx, (dispatchId) =>
        conversations.delegation.begin(dispatchId, {
          sessionId: ctx.session.id,
          callId,
          name: capability.name,
          startedAt: ctx.now.toISOString(),
        }),
      );
    },
    async "turn.settled"(_event, ctx) {
      await updateDelegation(ctx, (dispatchId) => conversations.delegation.end(dispatchId));
    },
  },
});
