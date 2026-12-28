/** @fileoverview The original requester can stop only the turn named by their Discord card. */
import type { ConversationStore } from "@repo/shared/conversations";
import { messageOf, Transient } from "@repo/shared/errors";
import {
  EXACT_TURN_RUNTIME,
  type CancelRequestPayload,
  type CancelResponse,
} from "@repo/shared/wire";
import { Result } from "better-result";
import eve from "eve/package.json" with { type: "json" };
import { SessionNotActiveError, type ActiveTurnSnapshot } from "eve/sessions";

/** A package upgrade must pass the active and idle regression before advertising Stop. */
export const EXACT_TURN_CANCEL_SUPPORTED = `eve-${eve.version}` === EXACT_TURN_RUNTIME;

type Commands = Pick<ConversationStore["cancellations"], "authorize" | "acknowledge">;

interface FixedSession {
  readonly id: string;
  getTurnState(): Promise<ActiveTurnSnapshot>;
  cancel(options: { turnId: string }): Promise<{ sessionId: string; deliveryId: string }>;
}

async function submit(
  commands: Commands,
  attachSession: (id: string) => FixedSession,
  payload: CancelRequestPayload,
): Promise<CancelResponse["status"]> {
  const authority = await commands.authorize(payload);
  if (authority !== "pending") return authority;
  const session = attachSession(payload.sessionId);
  if (session.id !== payload.sessionId) return "stale";
  const turn = await session.getTurnState();
  if (turn.status === "idle") return "no-active-turn";
  if (
    turn.truncated ||
    turn.turnId !== payload.eveTurnId ||
    turn.caller?.type !== "user" ||
    turn.caller.issuer !== undefined ||
    turn.caller.id !== payload.principal.userId
  )
    return "stale";

  // A reset or input response can win during the snapshot read. Eve guards the last race by turn ID.
  const current = await commands.authorize(payload);
  if (current !== "pending") return current;
  const receipt = await session.cancel({ turnId: payload.eveTurnId });
  if (receipt.sessionId !== payload.sessionId || !receipt.deliveryId) return "stale";
  await commands.acknowledge(payload, "accepted");
  return "accepted";
}

/** Only turn.settled can mark a render cancelled. This response confirms admission alone. */
export async function cancelDiscordTask(
  commands: Commands,
  attachSession: (id: string) => FixedSession,
  payload: CancelRequestPayload,
): Promise<Result<CancelResponse, Transient>> {
  if (!EXACT_TURN_CANCEL_SUPPORTED) return Result.ok({ ok: true, status: "unsupported" });
  const result = await Result.tryPromise(() => submit(commands, attachSession, payload));
  if (Result.isOk(result)) return Result.ok({ ok: true, status: result.value });
  const { cause } = result.error;
  if (SessionNotActiveError.is(cause) && !cause.retryable)
    return Result.ok({ ok: true, status: "no-active-turn" });
  return Result.err(
    new Transient({ operation: "deliver exact turn cancellation", detail: messageOf(cause) }),
  );
}
