/** @fileoverview Redis holds the desired state even when the bot cannot receive an immediate wakeup. */
import type { ConversationStore, RenderControls } from "@repo/shared/conversations";
import { InvariantViolated, type KnownError, Transient, messageOf } from "@repo/shared/errors";
import { BOT_ROUTES } from "@repo/shared/wire";
import type { ParkedPayload, RenderArtifact, RenderEmbed, RenderIntent } from "@repo/shared/wire";
import { isPanic, Result } from "better-result";

import type { resolveBotBaseUrl } from "../bot/endpoint.ts";
import { traceHeaders } from "../telemetry.ts";
import { EXACT_TURN_CANCEL_SUPPORTED } from "./cancellation.ts";

type RenderPublication = Awaited<ReturnType<ConversationStore["render"]["publish"]>>;
const controls: RenderControls | undefined = EXACT_TURN_CANCEL_SUPPORTED
  ? { capability: "exact-turn-cancel-v1" }
  : undefined;

export interface FooterInput {
  readonly referenceId?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly tokens?: number | undefined;
  readonly toolCalls?: number | undefined;
  readonly alexandria?: boolean;
}

/** Omit missing usage counters so the footer only shows measured values. */
export function renderFooter(input: FooterInput): string {
  const parts: string[] = [];
  if (input.referenceId !== undefined) parts.push(`\`${input.referenceId}\``);
  if (input.alexandria) parts.push("Alexandria");
  if (input.durationMs !== undefined) parts.push(`${(input.durationMs / 1_000).toFixed(1)}s`);
  if (input.tokens !== undefined) parts.push(`${input.tokens.toLocaleString("en-US")} tokens`);
  if (input.toolCalls !== undefined && input.toolCalls > 0) {
    parts.push(`${input.toolCalls} root action${input.toolCalls === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}

export interface RenderPublisherDeps {
  readonly store: Pick<ConversationStore["render"], "publish" | "settleAndPark">;
  readonly botUrl: () => ReturnType<typeof resolveBotBaseUrl>;
  readonly botSecret: string;
  readonly artifacts?:
    | ((dispatchId: string) => Promise<Result<RenderArtifact[], KnownError>>)
    | undefined;
  readonly embeds?:
    | ((dispatchId: string) => Promise<Result<RenderEmbed[] | undefined, KnownError>>)
    | undefined;
}

/** A failed callback only delays delivery until the next Redis recovery sweep. */
async function wakeBot(deps: RenderPublisherDeps, dispatchId: string) {
  const endpoint = await deps.botUrl();
  if (Result.isError(endpoint)) {
    console.warn("bot render callback unavailable", endpoint.error);
    return;
  }
  const response = await Result.tryPromise({
    try: () =>
      fetch(new URL(BOT_ROUTES.render, endpoint.value), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${deps.botSecret}`,
          ...traceHeaders(),
        },
        body: JSON.stringify({ dispatchId }),
        signal: AbortSignal.timeout(3_000),
      }),
    catch: (cause) => new Transient({ operation: "wake bot renderer", detail: messageOf(cause) }),
  });
  if (Result.isError(response)) console.warn("bot render callback failed", response.error);
  else if (!response.value.ok) console.warn("bot render callback returned", response.value.status);
}

/** A missing attachment must not leave the conversation waiting for a turn that already ended. */
function attachmentFailure(intent: RenderIntent, error: KnownError): RenderIntent {
  console.warn("could not prepare reply attachments", error);
  return {
    dispatchId: intent.dispatchId,
    continuationKey: intent.continuationKey,
    messageId: intent.messageId,
    sessionId: intent.sessionId,
    eveTurnId: intent.eveTurnId,
    revision: intent.revision,
    traceparent: intent.traceparent,
    authoredAt: intent.authoredAt,
    phase: "failed",
    text: "I could not prepare the reply attachments.",
    activity: "",
  };
}

/** Resolve files at both write boundaries because the parked frame replaces earlier publications. */
export function createRenderPublisher(deps: RenderPublisherDeps) {
  const withArtifacts = async (intent: RenderIntent): Promise<Result<RenderIntent, KnownError>> => {
    if (intent.phase !== "completed") return Result.ok(intent);
    const [artifacts, embeds] = await Promise.all([
      deps.artifacts?.(intent.dispatchId),
      deps.embeds?.(intent.dispatchId),
    ]);
    const frame = { ...intent };
    if (artifacts) {
      if (Result.isError(artifacts)) return Result.err(artifacts.error);
      frame.artifacts = artifacts.value;
    }
    // The reply text already describes the embed, so it can stand alone.
    if (embeds) {
      if (Result.isError(embeds)) console.warn("reply embeds could not be read", embeds.error);
      else if (embeds.value !== undefined) frame.embeds = embeds.value;
    }
    return Result.ok(frame);
  };

  return {
    publish: async (intent: RenderIntent): Promise<Result<RenderPublication, KnownError>> => {
      const frame = await withArtifacts(intent);
      if (Result.isError(frame)) return Result.err(frame.error);
      const publication = await Result.tryPromise({
        try: () => deps.store.publish(frame.value, controls),
        catch: (cause) =>
          new Transient({ operation: "publish render intent", detail: messageOf(cause) }),
      });
      if (Result.isOk(publication) && publication.value.accepted && publication.value.shouldWake)
        await wakeBot(deps, intent.dispatchId);
      return publication;
    },

    settleAndPark: async (
      intent: RenderIntent,
      parked: ParkedPayload,
    ): Promise<Result<number | undefined, KnownError>> => {
      const frame = await withArtifacts(intent);
      // Redis accepts a repeated revision only when the frame bytes match exactly.
      const terminal = Result.isError(frame) ? attachmentFailure(intent, frame.error) : frame.value;
      return Result.tryPromise(
        {
          try: () => deps.store.settleAndPark(terminal, parked, controls),
          catch: (cause) =>
            isPanic(cause)
              ? new InvariantViolated({
                  invariant: "terminal render revision",
                  detail: messageOf(cause),
                })
              : new Transient({
                  operation: "settle and park render intent",
                  detail: messageOf(cause),
                }),
        },
        {
          retry: {
            times: 2,
            delayMs: 100,
            backoff: "exponential",
            shouldRetry: (error) => Transient.is(error),
          },
        },
      );
    },
  };
}
