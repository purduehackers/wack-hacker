/** @fileoverview Types for the conversation reconciler. */

import type {
  CancellationStatus,
  ConversationStore,
  HitlClaimInput,
} from "@repo/shared/conversations";
import type { KnownError } from "@repo/shared/errors";
import type { Reporter } from "@repo/shared/result/observe";
import type {
  CancelRequestPayload,
  InteractionPayload,
  MessagePayload,
  RenderIntent,
  RenderTarget,
  ResetPayload,
  ScheduledFirePayload,
} from "@repo/shared/wire";
import type { Result } from "better-result";

import type { AgentError } from "../../agent/client.ts";
import type { DiscordRest } from "../../agent/render/discord-rest.ts";
import type { RendererProjection } from "../../agent/render/renderer.ts";
import type { ConversationAgentClient } from "../../agent/routed-client.ts";
import type { ScheduledDiscordAdapter } from "../../agent/scheduled.ts";
import type { TurnMessageWriter } from "../../agent/turn-messages.ts";

export interface ConversationFlowDeps {
  readonly eve: ConversationAgentClient;
  readonly store: ConversationStore;
  readonly rest: DiscordRest;
  readonly turnMessages: TurnMessageWriter;
  readonly schedules: ScheduledDiscordAdapter;
  readonly reporter: Reporter;
}

export interface ConversationAnswer {
  readonly claim: HitlClaimInput;
  readonly payload: InteractionPayload;
}

export type ConversationAnswerResult =
  | { readonly status: "accepted" }
  | { readonly status: "taken" | "stale" }
  | { readonly status: "failed"; readonly error: AgentError };

export interface RenderWork {
  readonly intent: RenderIntent;
  readonly target: RenderTarget;
  readonly projection: RendererProjection;
  readonly appliedRevision: number;
}

export interface ConversationWake {
  readonly dispatchId?: string;
  readonly continuationKey?: string;
}

export interface ConversationFlow {
  submit(payload: MessagePayload): Promise<Result<void, AgentError>>;
  reset(payload: ResetPayload): Promise<Result<void, KnownError>>;
  answer(answer: ConversationAnswer): Promise<ConversationAnswerResult>;
  cancel(payload: CancelRequestPayload): Promise<CancellationStatus>;
  supportsCancel(target: {
    readonly continuationKey: string;
    readonly dispatchId: string;
  }): Promise<boolean>;
  admitSchedule(payload: ScheduledFirePayload): Promise<Result<void, KnownError>>;
  wake(hint?: ConversationWake): void;
  sweep(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Sweep steps share pending work and check for shutdown before starting more.
 */
export interface FlowRuntime {
  readonly deps: ConversationFlowDeps;
  readonly pendingDispatches: Set<string>;
  readonly pendingContinuations: Set<string>;
  readonly isStopped: () => boolean;
}
