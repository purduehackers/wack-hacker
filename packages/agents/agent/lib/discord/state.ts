/** @fileoverview Discord delivery state for a single Eve turn, including pauses for input. */

import { sliceText } from "@repo/shared/text";
import type {
  DeliveryPayload,
  RenderAuthorization,
  RenderInputRequest,
  RenderIntent,
} from "@repo/shared/wire";
import type { ActiveTurnSnapshot } from "eve/channels";
import type { SessionAuthContext } from "eve/context";
import type { ContentCompletedData, ContentDeltaData, ErrorInfo, TurnOutcome } from "eve/events";
import { z } from "zod";

import { discordSnowflake } from "../schema.ts";

interface TextBlock {
  readonly partId: string;
  text: string;
  complete: boolean;
}

/** The Discord dispatch owns every render, even when another user approves a tool. */
export interface DiscordChannelState {
  channelId: string;
  threadId?: string | undefined;
  activeMessageId?: string | undefined;
  activeDispatchId?: string | undefined;
  activeEveTurnId?: string | undefined;
  requesterId?: string | undefined;
  alexandria?: "requested" | "read" | undefined;
  blocks: TextBlock[];
  activity: string;
  turnStartedAt?: number;
  pendingInputRequestIds: string[];
  answeredInputRequestIds: string[];
  renderInputRequests: RenderInputRequest[];
  renderAuthorizations: RenderAuthorization[];
  renderRevision: number;
  lastRenderPublishedAt: number;
  lastRenderPreview: string;
  renderSettled: boolean;
}

/** Create independent collections for every new turn. */
export function initialDiscordState(): DiscordChannelState {
  return {
    channelId: "",
    blocks: [],
    activity: "",
    pendingInputRequestIds: [],
    answeredInputRequestIds: [],
    renderInputRequests: [],
    renderAuthorizations: [],
    renderRevision: 0,
    lastRenderPublishedAt: 0,
    lastRenderPreview: "",
    renderSettled: false,
  };
}

/** Seed the address and dispatch before the first turn starts. */
export function stateForMessage(payload: DeliveryPayload): DiscordChannelState {
  return {
    ...initialDiscordState(),
    channelId: payload.thread?.id ?? payload.channel.id,
    threadId: payload.thread?.id,
    activeMessageId: payload.messageId,
    activeDispatchId: payload.dispatchId,
    requesterId: payload.principal.userId,
  };
}

const transportId = z.string().min(1);

/** A correction can stop work but must leave any open confirmation or sign-in intact. */
export function canSteerTurn(
  turn: ActiveTurnSnapshot,
): turn is ActiveTurnSnapshot & { readonly turnId: string } {
  if (!turn.turnId || turn.status === "idle" || turn.truncated) return false;
  if (turn.waitingOn?.some((kind) => kind !== "tasks")) return false;
  return turn.status === "running" || (turn.waitingOn?.includes("tasks") ?? false);
}

/** Eve only applies the channel seed on creation. Follow-ups carry the address in their assertion. */
export function beginDiscordTurn(
  state: DiscordChannelState,
  turnId: string,
  auth: SessionAuthContext | null | undefined,
): void {
  if (state.activeEveTurnId === turnId) return;
  const attributes = auth?.attributes;
  Object.assign(state, initialDiscordState(), {
    activeEveTurnId: turnId,
    activeMessageId: transportId.safeParse(attributes?.["discordMessageId"]).data,
    activeDispatchId: transportId.safeParse(attributes?.["discordDispatchId"]).data,
    channelId: transportId.safeParse(attributes?.["renderChannelId"]).data ?? "",
    threadId: transportId.safeParse(attributes?.["threadId"]).data,
    requesterId: discordSnowflake.safeParse(auth?.principalId).data,
    alexandria: attributes?.["alexandriaRequested"] === "1" ? "requested" : undefined,
    turnStartedAt: Date.now(),
    activity: "thinking…",
  });
}

/** A tool request can reveal an archive turn after the model starts narrating. */
export function markAlexandriaRequested(state: DiscordChannelState): void {
  if (state.alexandria !== undefined) return;
  state.alexandria = "requested";
  state.blocks = [];
}

const archiveResult = z.object({ source: z.literal("Alexandria"), result: z.string() });

/** A skill load or failed lookup cannot support a citation. */
export function acceptAlexandriaResult(state: DiscordChannelState, output: unknown): void {
  if (state.alexandria === "requested" && archiveResult.safeParse(output).success)
    state.alexandria = "read";
}

/** Eve labels only the first delta. Ignore unknown parts and all reasoning or file content. */
export function appendStreamingMessage(state: DiscordChannelState, data: ContentDeltaData): void {
  if (state.alexandria !== undefined) return;
  const block = state.blocks.find(({ partId }) => partId === data.partId);
  if (block !== undefined) {
    if (!block.complete) block.text += data.delta;
  } else if (data.kind === "text") {
    state.blocks.push({ partId: data.partId, text: data.delta, complete: false });
  }
}

/** Replace previews by part ID so retries cannot duplicate the completed text. */
export function completeStreamingMessage(
  state: DiscordChannelState,
  data: ContentCompletedData,
): void {
  if (data.kind !== "text") return;
  if (state.alexandria === "requested") return;
  if (state.alexandria === "read" && (data.phase !== "reply" || data.interrupted)) return;
  const text = z.string().safeParse(data.value).data ?? data.fallbackText;
  if (text === undefined) return;
  const block = state.blocks.find(({ partId }) => partId === data.partId);
  if (block === undefined) {
    state.blocks.push({ partId: data.partId, text, complete: true });
  } else {
    block.text = text;
    block.complete = true;
  }
}

/** Keep narration from earlier tool steps alongside the final answer. */
export function visibleText(state: DiscordChannelState): string {
  return state.blocks
    .map(({ text }) => text)
    .filter((text) => text !== "")
    .join("\n\n");
}

/** A failed session can cancel its turn. Show the failure if Eve records both together. */
export function terminalPresentation(
  state: DiscordChannelState,
  outcome: TurnOutcome,
  error?: ErrorInfo,
): Pick<RenderIntent, "phase" | "text" | "activity"> {
  const phase = error === undefined ? outcome : "failed";
  const archiveUnavailable = phase === "completed" && state.alexandria === "requested";
  return {
    phase,
    text: archiveUnavailable
      ? "I couldn't complete the Alexandria lookup. No archive result was returned."
      : sliceText(visibleText(state), 12_000),
    activity: phase === "cancelled" ? "Cancelled. Earlier actions still apply." : "",
  };
}
