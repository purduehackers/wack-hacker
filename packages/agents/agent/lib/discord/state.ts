/** Durable Discord adapter state and its per-turn transitions. */

import type { DeliveryPayload, RenderAuthorization, RenderInputRequest } from "@repo/shared/wire";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

type AuthAttributes = SessionAuthContext["attributes"];

/** Attributes are string-or-list valued, and a blank transport id is no id at all. */
const presentAttribute = z.string().min(1);

export interface DiscordChannelState {
  channelId: string;
  threadId?: string;
  /** Discord user message currently being answered. Correlates the park signal. */
  activeMessageId?: string;
  /** Exact queue delivery epoch for replay-safe completion. */
  activeDispatchId?: string;
  /** Latest Eve turn for this delivery, used to reject replayed waiting events. */
  activeEveTurnId?: string;
  /** Only the completed response after the last action belongs in Discord. */
  text: string;
  alexandria?: "requested" | "read";
  /** Outstanding HITL requests keep normal Discord messages queued. */
  pendingInputRequestIds: string[];
  /** Responses already queued into Eve while another required request remains. */
  answeredInputRequestIds: string[];
  pendingAuthorizationNames: string[];
  /** Presentation-safe HITL details copied into the bot-owned render intent. */
  renderInputRequests: RenderInputRequest[];
  /** Private challenges delivered by the bot only to their intended user. */
  renderAuthorizations: RenderAuthorization[];
  renderRevision: number;
  lastRenderPublishedAt: number;
  /** Final desired state is durable before the normal-message queue advances. */
  renderSettled: boolean;
  finalRenderPhase?: "completed" | "failed";
  finalRenderFooter?: string;
}

export function initialDiscordState(): DiscordChannelState {
  return {
    channelId: "",
    text: "",
    pendingInputRequestIds: [],
    answeredInputRequestIds: [],
    pendingAuthorizationNames: [],
    renderInputRequests: [],
    renderAuthorizations: [],
    renderRevision: 0,
    lastRenderPublishedAt: 0,
    renderSettled: false,
  };
}

/** Seed used only when Eve creates a new session. Follow-ups are hydrated from auth attributes. */
export function stateForMessage(payload: DeliveryPayload): DiscordChannelState {
  return {
    ...initialDiscordState(),
    channelId: payload.thread?.id ?? payload.channel.id,
    ...(payload.thread === undefined ? {} : { threadId: payload.thread.id }),
    activeMessageId: payload.messageId,
    activeDispatchId: payload.dispatchId,
  };
}

function stringAttribute(attributes: AuthAttributes, key: string): string | undefined {
  return presentAttribute.safeParse(attributes[key]).data;
}

/**
 * Adopts the transport target carried by the current delivery's authenticated
 * assertion. Eve ignores `send(..., { state })` for an existing session, while
 * `session.auth.current` is deliberately refreshed for every delivery.
 */
export function beginDiscordTurn(state: DiscordChannelState, attributes: AuthAttributes): void {
  const messageId = stringAttribute(attributes, "discordMessageId");
  const dispatchId = stringAttribute(attributes, "discordDispatchId");
  const renderChannelId = stringAttribute(attributes, "renderChannelId");

  // An inputResponses delivery starts another Eve turn with clicker auth but no
  // message transport attributes. Keep unanswered required requests locally:
  // Eve can remain parked without re-emitting the original batch.
  if (messageId === undefined || dispatchId === undefined || renderChannelId === undefined) {
    const answeredRequestId = stringAttribute(attributes, "discordInputRequestId");
    if (answeredRequestId !== undefined) {
      state.answeredInputRequestIds = [
        ...new Set([...state.answeredInputRequestIds, answeredRequestId]),
      ];
      const represented = new Set(state.renderInputRequests.map(({ requestId }) => requestId));
      const unrenderable = state.pendingInputRequestIds.filter(
        (requestId) => requestId !== answeredRequestId && !represented.has(requestId),
      );
      const remaining = state.renderInputRequests.filter(
        ({ requestId }) => requestId !== answeredRequestId,
      );
      if (remaining.some(({ kind }) => kind !== "question") || unrenderable.length > 0) {
        state.renderInputRequests = remaining;
        state.pendingInputRequestIds = [
          ...remaining.map(({ requestId }) => requestId),
          ...unrenderable,
        ];
      } else {
        // Once every required request is covered Eve dismisses any omitted
        // questions, so keeping their controls would manufacture stale turns.
        state.renderInputRequests = [];
        state.pendingInputRequestIds = [];
        state.answeredInputRequestIds = [];
      }
    }
    state.text = "";
    state.lastRenderPublishedAt = 0;
    state.renderSettled = false;
    delete state.finalRenderPhase;
    delete state.finalRenderFooter;
    return;
  }

  state.channelId = renderChannelId;
  state.activeMessageId = messageId;
  state.activeDispatchId = dispatchId;

  const threadId = stringAttribute(attributes, "threadId");
  if (threadId === undefined) delete state.threadId;
  else state.threadId = threadId;

  state.text = "";
  if (attributes.alexandriaRequested === "1") state.alexandria = "requested";
  else delete state.alexandria;
  state.pendingInputRequestIds = [];
  state.answeredInputRequestIds = [];
  state.pendingAuthorizationNames = [];
  state.renderInputRequests = [];
  state.renderAuthorizations = [];
  state.renderRevision = 0;
  state.lastRenderPublishedAt = 0;
  state.renderSettled = false;
  delete state.finalRenderPhase;
  delete state.finalRenderFooter;
}

export function isWaitingForHuman(state: DiscordChannelState): boolean {
  return state.pendingInputRequestIds.length > 0 || state.pendingAuthorizationNames.length > 0;
}

/** A tool step can contain provisional prose, even when followed by a pause. */
export function completeStreamingMessage(
  state: DiscordChannelState,
  input: { readonly message: string | null; readonly finishReason?: string },
): void {
  if (state.alexandria === "requested" || input.finishReason === "tool-calls") return;
  if (input.message !== null) state.text = input.message;
}
