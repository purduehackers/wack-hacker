/**
 * @fileoverview Exercise the installed Eve session handle and both owners of a cancel command.
 * A transport stub delivers each command without changing the target or consulting a live session.
 */
import { createRequire } from "node:module";

import { wireNull } from "@repo/shared/json";
import { panic } from "better-result";

import { createSession } from "../../../node_modules/eve/dist/src/channel/session.js";
import type {
  DispatchSessionInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "../../../node_modules/eve/dist/src/channel/types.js";
import type { Fact } from "../../../node_modules/eve/dist/src/protocol/session-events/facts.js";
import { initialSessionProjection } from "../../../node_modules/eve/dist/src/protocol/session-projection.js";
import { foldLine } from "../../../node_modules/eve/dist/src/protocol/session-projection/fold.js";

type Cancel = Extract<SessionCommand, { kind: "cancel" }>;
type Observer = (command: Cancel) => void;
type Scenario = "running" | "background" | "budget";

const sessionId = "discord-session";
const turnId = "turn_1";

// Eve ships these three owner modules as JavaScript without declarations.
const load = createRequire(import.meta.url);
const { SessionInputQueue }: { SessionInputQueue: new () => { readonly pendingCount: number } } =
  load("../../../node_modules/eve/dist/src/execution/session/input-queue.js");

function checkpoint(scenario: Scenario) {
  const projection = initialSessionProjection();
  const facts: Fact[] = [
    { type: "session.started", data: {} },
    {
      type: "turn.started",
      data: { turnId: "turn_0", cause: { deliveryId: "first" }, follows: wireNull },
    },
    { type: "turn.settled", data: { turnId: "turn_0", outcome: "completed" } },
    { type: "turn.started", data: { turnId, cause: { deliveryId: "second" }, follows: "turn_0" } },
  ];
  if (scenario === "background")
    facts.push({ type: "turn.settled", data: { turnId, outcome: "completed" } });
  if (scenario === "budget") {
    facts.push({
      type: "interaction.opened",
      data: {
        interactionId: "budget",
        subject: { turnId },
        request: { kind: "budget", prompt: "Continue?" },
      },
    });
  }
  foldLine(projection.view, { at: "2026-12-01T00:00:00Z", facts }, 0);
  const session = { sessionId, state: { "eve.harness.sessionProjection": projection } };
  return { serializedContext: {}, sessionState: { version: 2, snapshot: { session } } };
}

function unexpected(): never {
  return panic("The cancel probe must use only the fixed-session dispatch path");
}

function fixture(scenario: Scenario) {
  const commands: Cancel[] = [];
  const listeners = new Set<Observer>();
  const ignored: { control: { deliveryId: string }; outcome: string; source: string }[] = [];

  function dispatchSession<T extends SessionCommand>(
    input: DispatchSessionInput<T>,
  ): Promise<SessionCommandResult<T>>;
  async function dispatchSession(input: DispatchSessionInput): Promise<SessionCommandResult> {
    if (input.command.kind !== "cancel" || input.sessionId !== sessionId) return unexpected();
    commands.push(input.command);
    for (const observer of listeners) observer(input.command);
    return { status: "accepted", sessionId };
  }

  const runtime: Runtime = {
    dispatchSession,
    dispatchContinuation: unexpected,
    resolveContinuation: unexpected,
    createSession: unexpected,
    getEventStream: unexpected,
    getLineStream: unexpected,
    getStreamTailIndex: unexpected,
  };
  const owner = {
    sessionId,
    cursor: checkpoint(scenario),
    queue: new SessionInputQueue(),
    inbox: {
      hasPending: () => commands.length > 0,
      next: async () => commands.shift(),
      onInterrupt(observer: Observer) {
        listeners.add(observer);
        return () => listeners.delete(observer);
      },
      onDelivery: () => () => undefined,
    },
    hasWorkingTasks: () => scenario === "background",
    ignore: async (settlement: (typeof ignored)[number]) => {
      ignored.push(settlement);
    },
  };

  return { session: createSession(sessionId, runtime), owner, ignored };
}

type Owner = ReturnType<typeof fixture>["owner"];
interface ActiveOwner {
  readonly signal: AbortSignal;
  dispose(): void;
}
const {
  ActiveTurn,
}: { ActiveTurn: new (input: Owner, identity: { principal: string }) => ActiveOwner } = load(
  "../../../node_modules/eve/dist/src/execution/session/active-turn.js",
);
const { nextTurnDelivery }: { nextTurnDelivery: (input: Owner) => Promise<{ kind: string }> } =
  load("../../../node_modules/eve/dist/src/execution/session/next-input.js");

/** The real owner observes the interrupt immediately while a turn runs. */
export async function probeActiveOwner() {
  const { session, owner } = fixture("running");
  const turn = new ActiveTurn(owner, { principal: "requester" });
  try {
    await session.cancel({ turnId: "turn_0" });
    const stale = turn.signal.aborted;
    await session.cancel({ turnId });
    return { stale, matching: turn.signal.aborted };
  } finally {
    turn.dispose();
  }
}

/** Compare a late Stop with a control that would cancel real work in the same owner. */
export async function probeIdleOwner(
  scenario: "background" | "budget",
  requestedTurn: "turn_0" | "turn_1",
) {
  const { session, owner, ignored } = fixture(scenario);
  const receipt = await session.cancel({ turnId: requestedTurn });
  const stale = await nextTurnDelivery(owner);
  await session.cancel(scenario === "budget" ? { turnId } : {});
  const control = await nextTurnDelivery(owner);
  return { deliveryId: receipt.deliveryId, ignored, stale, control };
}
