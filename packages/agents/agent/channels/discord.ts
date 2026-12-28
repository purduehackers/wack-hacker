/** @fileoverview Authenticate gateway deliveries and publish durable Discord renders from Eve events. */

import { createHash } from "node:crypto";

import { bearerMatches } from "@repo/shared/bearer";
import { createConversationStore, EXECUTION_PROBE_ROUTE } from "@repo/shared/conversations";
import { getDb } from "@repo/shared/db";
import {
  InvalidInput,
  messageOf,
  RecoveryRequired,
  serializeError,
  Transient,
} from "@repo/shared/errors";
import { getRedis } from "@repo/shared/redis";
import { sliceText } from "@repo/shared/text";
import {
  BOT_ROUTES,
  decodeCancelRequestPayload,
  decodeDeliveryPayload,
  decodeInteractionPayload,
  decodeResetRequestPayload,
  decodeSteerRequestPayload,
  EXACT_TURN_RUNTIME,
  WIRE_ROUTES,
} from "@repo/shared/wire";
import type { DeliveryPayload, ParkedPayload, RenderIntent, WireResponse } from "@repo/shared/wire";
import { getVercelOidcToken } from "@vercel/oidc";
import { Result } from "better-result";
import { defineChannel, POST, type ChannelEventContext, type ChannelFrom } from "eve/channels";
import { createUnauthorizedResponse } from "eve/channels/auth";
import {
  call,
  callOutputSource,
  calls,
  failure,
  interaction,
  part,
  runs,
  showsActivity,
  type Capability,
  type InteractionOpenedData,
  type TurnOutcome,
} from "eve/events";
import type { Session } from "eve/sessions";
import { z } from "zod";

import { env, tursoConfig } from "../env.ts";
import { artifactDownload } from "../lib/artifacts/download.ts";
import { deliveryArtifacts } from "../lib/artifacts/store.ts";
import { resolveBotBaseUrl } from "../lib/bot/endpoint.ts";
import { authFor } from "../lib/discord/auth.ts";
import { cancelDiscordTask } from "../lib/discord/cancellation.ts";
import { deliveryEmbeds } from "../lib/discord/embeds.ts";
import { createExecutionBridge, executionIdentity } from "../lib/discord/execution-bridge.ts";
import { applyInputRequests } from "../lib/discord/input-requests.ts";
import { discordMessageContent } from "../lib/discord/message-input.ts";
import { createRenderPublisher, renderFooter } from "../lib/discord/render-intent.ts";
import {
  acceptAlexandriaResult,
  appendStreamingMessage,
  beginDiscordTurn,
  canSteerTurn,
  completeStreamingMessage,
  initialDiscordState,
  markAlexandriaRequested,
  terminalPresentation,
  visibleText,
  stateForMessage,
} from "../lib/discord/state.ts";
import type { DiscordChannelState } from "../lib/discord/state.ts";
import { ApprovalPolicyStore } from "../lib/policy/approval-record.ts";
import { storedInt } from "../lib/schema.ts";
import {
  currentTraceId,
  currentTraceparent,
  traceHeaders,
  turnTokenKey,
} from "../lib/telemetry.ts";
import { welcomeResponse } from "../lib/welcome/chat.ts";

const redis = getRedis({
  url: env.REDIS_URL,
});
const conversations = createConversationStore({ redis });
const executionBridge = createExecutionBridge({
  store: conversations,
  requireRouting: env.AGENT_EXECUTION_TARGETS !== undefined,
  identity: () =>
    executionIdentity({
      deploymentId: env.VERCEL_DEPLOYMENT_ID,
      projectId: env.VERCEL_PROJECT_ID,
      localId: env.AGENT_EXECUTION_ID,
      hosted: env.VERCEL === "1",
      sandbox: "durable-bash-v2",
    }),
});

/** Cancel only the observed turn. Questions and approvals must survive a follow-up. */
async function steerActiveTurn(
  active: Session | undefined,
  continuationKey: string,
): Promise<void> {
  if (active === undefined) return;
  if ((await conversations.deliveries.parked(continuationKey)) !== undefined) return;
  const turn = await active.getTurnState();
  if (!canSteerTurn(turn)) return;
  await active.cancel({ turnId: turn.turnId });
  console.info(
    JSON.stringify({ event: "discord.turn.steered", continuationKey, sessionId: active.id }),
  );
}

const renderPublisher = createRenderPublisher({
  store: conversations.render,
  botUrl: () => resolveBotBaseUrl(redis, env.BOT_URL),
  botSecret: env.BOT_INGRESS_SECRET,
  artifacts: env.ARTIFACT_READ_WRITE_TOKEN ? deliveryArtifacts : undefined,
  embeds: (dispatchId) => deliveryEmbeds(redis, dispatchId),
});
const approvalPolicyStore = new ApprovalPolicyStore(redis);

const RESET_DRAIN_TIMEOUT_MS = 8_000;

async function waitForResetCutover(
  continuationKey: string,
  resetId: string,
): Promise<"ready" | "stale" | "busy"> {
  const deadline = Date.now() + RESET_DRAIN_TIMEOUT_MS;
  do {
    const status = await conversations.resetCutoverStatus(continuationKey, resetId);
    if (status !== "busy") return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return "busy";
}

/** The bot's bearer, compared in constant time by the shared helper. */
function botAuthenticated(request: Request): boolean {
  return bearerMatches(request.headers.get("authorization") ?? undefined, env.AGENT_INGRESS_SECRET);
}

function ok(sessionId: string, continuationToken: string): Response {
  const body: WireResponse = { ok: true, sessionId, continuationToken };
  return Response.json(body);
}

function failed(error: Error, status = 400): Response {
  const { tag, message } = serializeError(error);
  const body: WireResponse = { ok: false, tag, message };
  return Response.json(body, { status });
}

function ownershipConflict() {
  return failed(
    new RecoveryRequired({
      operation: "Discord session lookup",
      detail: "the session owner changed during delivery",
      remediation: "restore the original owner or reset this conversation",
    }),
    409,
  );
}

/** Fixed handles prevent Eve from replacing a stranded owner during a follow-up. */
async function deliverMessage(
  payload: DeliveryPayload,
  from: ChannelFrom<DiscordChannelState>,
  active: Session | undefined,
  routed: boolean,
) {
  const auth = authFor(payload.principal, {
    content: payload.content,
    channelId: payload.channel.id,
    threadId: payload.thread?.id,
    messageId: payload.messageId,
    dispatchId: payload.dispatchId,
    renderChannelId: payload.thread?.id ?? payload.channel.id,
    source: payload.kind === "scheduled" ? "scheduled" : "chat",
    scheduleId: payload.scheduleId,
    occurrenceId: payload.occurrenceId,
  });
  const options = { auth, idempotencyKey: payload.dispatchId };
  const content = discordMessageContent(payload);
  if (active) {
    await steerActiveTurn(active, payload.continuationKey);
    return active.send(content, options);
  }
  const address = from(payload.continuationKey);
  const state = stateForMessage(payload);
  if (!routed) return address.send(content, { ...options, state });
  // Reject a different owner that claimed the address after the probe.
  const created = await address.create({ auth, state });
  if (!created.created) return ownershipConflict();
  return created.session.send(content, options);
}

async function readPayload<T>(
  request: Request,
  decode: (body: unknown) => Result<T, InvalidInput>,
): Promise<Result<T, InvalidInput>> {
  const body = await Result.tryPromise({
    try: async (): Promise<unknown> => request.json(),
    catch: () => new InvalidInput({ subject: "Discord request", issues: ["invalid JSON"] }),
  });
  return body.andThen(decode);
}

async function acceptedInteractionResponse(interactionId: string): Promise<Response> {
  const receipt = await conversations.interactions.receipt(interactionId);
  if (Result.isError(receipt)) return failed(receipt.error, 500);
  if (receipt.value?.status !== "accepted") {
    return failed(
      new Transient({
        operation: "read interaction receipt",
        detail: "accepted interaction receipt is missing",
      }),
      500,
    );
  }
  return ok(receipt.value.sessionId, receipt.value.continuationToken);
}

/** What `context` builds, and therefore what the `channel` argument carries. */
interface DiscordChannelContext {
  state: DiscordChannelState;
}

const RENDER_PUBLISH_INTERVAL_MS = 1_500;
const LIVE_TEXT_CHARS = 4_000;

type EventContext = ChannelEventContext<DiscordChannelContext>;

const authorizationUrlSchema = z
  .url({ protocol: /^https$/u, normalize: true, abort: true })
  .max(2_048)
  .refine((value) => {
    const url = URL.parse(value);
    return url?.username === "" && url.password === "";
  }, "expected an HTTPS URL without embedded credentials");

const expirationSchema = z
  .string()
  .max(64)
  .refine((value) => Number.isFinite(Date.parse(value)));

function authorizationId(interactionId: string): string {
  return createHash("sha256").update(interactionId).digest("base64url").slice(0, 22);
}

function challengeTtl(expiresAt: string | undefined): number {
  if (expiresAt === undefined) return 10 * 60;
  const ttl = Math.ceil((Date.parse(expiresAt) - Date.now()) / 1_000);
  if (ttl < 1) return 1;
  return ttl > 60 * 60 ? 60 * 60 : ttl;
}

/** Sign-in credentials belong in the expiring private store, never in a public render. */
async function openSignIn(state: DiscordChannelState, data: InteractionOpenedData): Promise<void> {
  const { requesterId, activeDispatchId } = state;
  const { request, audience } = data;
  const challenge = request.signIn;
  if (
    challenge?.waitsOn !== undefined ||
    requesterId === undefined ||
    activeDispatchId === undefined
  )
    return;
  if (audience !== undefined && !audience.principalIds.includes(requesterId)) return;
  if (challenge?.principal?.type === "user" && challenge.principal.id !== requesterId) return;
  const id = authorizationId(data.interactionId);
  const expiresAt = expirationSchema.safeParse(challenge?.expiresAt).data;
  const name = challenge?.name || "connection";
  await conversations.authorizations.store(
    activeDispatchId,
    id,
    {
      description: sliceText(request.prompt, 1_000),
      url: authorizationUrlSchema.safeParse(challenge?.url ?? request.link?.url).data,
      userCode: challenge?.userCode === undefined ? undefined : sliceText(challenge.userCode, 128),
      expiresAt,
      instructions:
        challenge?.instructions === undefined
          ? undefined
          : sliceText(challenge.instructions, 1_000),
    },
    challengeTtl(expiresAt),
  );
  state.renderAuthorizations = [
    ...state.renderAuthorizations.filter((current) => current.id !== id),
    {
      id,
      name: sliceText(name, 128),
      recipientUserId: requesterId,
      displayName:
        challenge?.displayName === undefined ? undefined : sliceText(challenge.displayName, 128),
    },
  ];
}

async function closeInteraction(state: DiscordChannelState, interactionId: string): Promise<void> {
  const id = authorizationId(interactionId);
  if (
    state.activeDispatchId !== undefined &&
    state.renderAuthorizations.some((entry) => entry.id === id)
  ) {
    await conversations.authorizations.forget(state.activeDispatchId, id);
    state.renderAuthorizations = state.renderAuthorizations.filter((entry) => entry.id !== id);
  }
  if (!state.pendingInputRequestIds.includes(interactionId)) return;
  state.answeredInputRequestIds.push(interactionId);
  state.pendingInputRequestIds = state.pendingInputRequestIds.filter(
    (pending) => pending !== interactionId,
  );
  state.renderInputRequests = state.renderInputRequests.filter(
    ({ requestId }) => requestId !== interactionId,
  );
}

/** Redis rejects stale dispatches and old revisions. A restored checkpoint may need one retry. */
async function publishDesiredRender(ctx: EventContext, force = false): Promise<void> {
  const state = ctx.channel.state;
  const {
    activeDispatchId: dispatchId,
    activeMessageId: messageId,
    activeEveTurnId: eveTurnId,
  } = state;
  if (!dispatchId || !messageId || !eveTurnId || !state.channelId || state.renderSettled) return;

  const now = Date.now();
  if (!force && now - state.lastRenderPublishedAt < RENDER_PUBLISH_INTERVAL_MS) return;
  const text = sliceText(visibleText(state), LIVE_TEXT_CHARS);
  const inputRequests = state.renderInputRequests.slice(0, 1);
  const authorizations = state.renderAuthorizations.slice(0, 5);
  const preview = JSON.stringify([
    state.activity,
    sliceText(text, 1_900),
    inputRequests,
    authorizations,
  ]);
  if (!force && state.lastRenderPreview === preview) return;
  const intent: RenderIntent = {
    dispatchId,
    continuationKey: state.threadId ?? state.channelId,
    messageId,
    sessionId: ctx.session.id,
    eveTurnId,
    revision: state.renderRevision + 1,
    phase: "streaming",
    text,
    activity: sliceText(state.activity, 1_000),
    traceparent: currentTraceparent(),
    authoredAt: new Date().toISOString(),
    inputRequests: inputRequests.length > 0 ? inputRequests : undefined,
    authorizations: authorizations.length > 0 ? authorizations : undefined,
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const publication = await renderPublisher.publish(intent);
    if (Result.isError(publication)) {
      warnFailure("publish Discord render intent", publication.error);
      return;
    }
    if (publication.value.accepted) {
      state.renderRevision = intent.revision;
      state.lastRenderPublishedAt = now;
      state.lastRenderPreview = preview;
      return;
    }
    if (publication.value.behindRevision === undefined) return;
    state.renderRevision = publication.value.behindRevision;
    intent.revision = state.renderRevision + 1;
  }
}

function describeCall(capability: Capability): string {
  if (capability.kind === "agent") {
    return capability.remote ? `asking ${capability.name}…` : `delegating to ${capability.name}…`;
  }
  if (capability.kind === "skill") return `loading ${capability.name}…`;
  return `calling ${capability.name}…`;
}

export default defineChannel<DiscordChannelState, DiscordChannelContext>({
  state: initialDiscordState(),
  turnPolicy: "queue",
  context: (state) => ({ state }),
  metadata: (state) => ({
    channelId: state.channelId,
    threadId: state.threadId ?? "",
  }),

  routes: [
    POST(WIRE_ROUTES.welcome, async (request) => {
      if (!botAuthenticated(request)) return createUnauthorizedResponse();
      return welcomeResponse(request, getDb(tursoConfig()));
    }),
    POST(EXECUTION_PROBE_ROUTE, async (request, { resolveSession }) => {
      if (!botAuthenticated(request)) return createUnauthorizedResponse();
      return executionBridge.probe(request, resolveSession);
    }),
    POST(WIRE_ROUTES.artifact, async (request) => {
      if (!botAuthenticated(request)) return createUnauthorizedResponse();
      return artifactDownload(request, conversations, executionBridge.guardArtifact);
    }),
    /** A user turn: a mention that opens a conversation, or a follow-up. */
    POST(WIRE_ROUTES.message, async (request, { from, resolveSession }) => {
      if (!botAuthenticated(request)) {
        return createUnauthorizedResponse({ status: 401, message: "bad bearer" });
      }

      const decoded = await readPayload(request, decodeDeliveryPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const payload = decoded.value;

      const binding = await executionBridge.guard(
        request,
        payload.continuationKey,
        payload.dispatchId,
      );
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      const active = await resolveSession(payload.continuationKey);
      if (binding.value && active?.id !== binding.value.sessionId) return ownershipConflict();

      // Claim before sending so an ambiguous failure cannot dispatch twice.
      const admission = await conversations.delivery.markLive(
        payload.continuationKey,
        payload.dispatchId,
        payload.messageId,
      );
      if (admission.status === "accepted") {
        if (binding.value && binding.value.sessionId !== admission.sessionId)
          return ownershipConflict();
        return ok(admission.sessionId, payload.continuationKey);
      }
      if (admission.status === "recovery-required") {
        return failed(
          new RecoveryRequired({
            operation: "discord delivery admission",
            detail: "an earlier delivery may have reached Eve without acknowledgement",
            remediation: "reset this conversation before retrying",
          }),
          409,
        );
      }
      if (admission.status !== "start") {
        return failed(
          new Transient({
            operation: "discord delivery admission",
            detail:
              admission.status === "in-progress"
                ? "this dispatch is already being accepted"
                : admission.status === "resetting"
                  ? "this conversation is being reset"
                  : "this dispatch is no longer active",
          }),
          409,
        );
      }

      try {
        // A retried receipt must never cancel the turn it already started.
        const delivery = await deliverMessage(payload, from, active, binding.value !== undefined);
        if (delivery instanceof Response) return delivery;
        const confirmed = binding.value
          ? await conversations.execution.confirmSession(
              payload.continuationKey,
              payload.dispatchId,
              binding.value.generation,
              delivery.sessionId,
              payload.messageId,
            )
          : await conversations.delivery.confirmSession(
              payload.continuationKey,
              payload.dispatchId,
              payload.messageId,
              delivery.sessionId,
            );
        if (!confirmed) {
          return failed(
            new RecoveryRequired({
              operation: "discord delivery admission",
              detail: "admission ownership expired while Eve was accepting the turn",
              remediation: "reset this conversation before retrying",
            }),
            409,
          );
        }
        return ok(delivery.sessionId, payload.continuationKey);
      } finally {
        await conversations.delivery.releaseIngress(payload.continuationKey, admission.attempt);
      }
    }),

    /** A component click answering a pending approval or question. */
    POST(WIRE_ROUTES.interaction, async (request, { from, attachSession }) => {
      if (!botAuthenticated(request)) {
        return createUnauthorizedResponse({ status: 401, message: "bad bearer" });
      }

      const decoded = await readPayload(request, decodeInteractionPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const payload = decoded.value;
      const binding = await executionBridge.guard(
        request,
        payload.continuationKey,
        payload.dispatchId,
      );
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      if (binding.value && !binding.value.sessionId) return ownershipConflict();
      const interactionId = payload.requestId;
      const answer =
        payload.optionId === undefined
          ? { interactionId, text: payload.freeform ?? "" }
          : { interactionId, optionId: payload.optionId };
      const { claim, identity } = await conversations.interaction.claim(payload);
      if (claim === "accepted") {
        await conversations.delivery.releaseIngress(payload.continuationKey, payload.interactionId);
        return acceptedInteractionResponse(payload.interactionId);
      }
      if (claim !== "claimed") {
        return failed(
          new InvalidInput({
            subject: "Discord interaction",
            issues: [
              claim === "in-progress"
                ? "interaction delivery is already in progress"
                : "input request is stale or invalid",
            ],
          }),
          409,
        );
      }

      try {
        const owner = binding.value?.sessionId
          ? attachSession(binding.value.sessionId)
          : from(payload.continuationKey);
        const delivery = await owner.respond([answer], {
          idempotencyKey: payload.interactionId,
          auth: authFor(payload.principal, {
            channelId: payload.authChannelId,
            threadId: payload.authThreadId,
            inputRequestId: payload.requestId,
            approvalRequester: payload.approvalRequester,
          }),
        });

        await conversations.interaction.accept(
          payload.interactionId,
          identity,
          delivery.sessionId,
          payload.continuationKey,
        );
        return ok(delivery.sessionId, payload.continuationKey);
      } finally {
        await conversations.delivery.releaseIngress(payload.continuationKey, payload.interactionId);
      }
    }),

    /** Stream reconnects each need a fresh, short-lived credential. */
    POST(WIRE_ROUTES.streamToken, async (request) => {
      if (!botAuthenticated(request)) {
        return createUnauthorizedResponse({ status: 401, message: "bad bearer" });
      }
      const decoded = await readPayload(request, decodeSteerRequestPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const binding = await executionBridge.guard(request, decoded.value.continuationKey);
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      if (binding.value && !binding.value.sessionId) return ownershipConflict();
      const token = await Result.tryPromise({
        try: () => getVercelOidcToken(),
        catch: () => new Transient({ operation: "mint a stream token", detail: "unavailable" }),
      });
      if (Result.isError(token)) return failed(token.error, 503);
      return Response.json({ token: token.value });
    }),

    /** Explicit `/new`-style retirement. */
    POST(WIRE_ROUTES.reset, async (request, { resolveSession }) => {
      if (!botAuthenticated(request)) {
        return createUnauthorizedResponse({ status: 401, message: "bad bearer" });
      }

      const decoded = await readPayload(request, decodeResetRequestPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const requested = await executionBridge.guard(request, decoded.value.continuationKey);
      if (Result.isError(requested)) return failed(requested.error, requested.error.status);
      const cutover = await waitForResetCutover(
        decoded.value.continuationKey,
        decoded.value.resetId,
      );
      if (cutover !== "ready") {
        return failed(
          new Transient({
            operation: "drain Discord delivery before reset",
            detail:
              cutover === "busy"
                ? "an admitted delivery is still entering Eve"
                : "reset cutover ownership was lost",
          }),
          cutover === "busy" ? 503 : 409,
        );
      }

      // The in-flight admission can acquire a session while reset waits for it to drain.
      const binding = await executionBridge.guard(request, decoded.value.continuationKey);
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      const session = await resolveSession(decoded.value.continuationKey);
      if (session && binding.value && session.id !== binding.value.sessionId)
        return ownershipConflict();
      await session?.end({ reason: decoded.value.reason });
      return Response.json({ ok: true, status: "accepted" });
    }),

    /** The bot already queued the correction. Cancelling releases the running turn. */
    POST(WIRE_ROUTES.steer, async (request, { resolveSession }) => {
      if (!botAuthenticated(request)) {
        return createUnauthorizedResponse({ status: 401, message: "bad bearer" });
      }
      const decoded = await readPayload(request, decodeSteerRequestPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const { continuationKey } = decoded.value;
      const binding = await executionBridge.guard(request, continuationKey);
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      const session = await resolveSession(continuationKey);
      if (binding.value && session?.id !== binding.value.sessionId) return ownershipConflict();
      await steerActiveTurn(session, continuationKey);
      return Response.json({ ok: true, status: "accepted" });
    }),

    POST(WIRE_ROUTES.cancel, async (request, { attachSession }) => {
      if (!botAuthenticated(request)) return createUnauthorizedResponse();
      const decoded = await readPayload(request, decodeCancelRequestPayload);
      if (Result.isError(decoded)) return failed(decoded.error);
      const binding = await executionBridge.guardTask(request, decoded.value);
      if (Result.isError(binding)) return failed(binding.error, binding.error.status);
      if (binding.value?.identity.runtime !== EXACT_TURN_RUNTIME)
        return Response.json({ ok: true, status: "unsupported" });
      const result = await cancelDiscordTask(
        conversations.cancellations,
        attachSession,
        decoded.value,
      );
      return Result.isError(result) ? failed(result.error, 503) : Response.json(result.value);
    }),
  ],

  events: {
    "turn.started"({ data }, ctx) {
      beginDiscordTurn(ctx.channel.state, data.turnId, ctx.session.auth.current);
    },

    async "content.delta"({ data, scope }, ctx) {
      const state = ctx.channel.state;
      if (state.alexandria !== undefined) return;
      // Eve scopes the first delta only. Later chunks identify their part by ID.
      if (scope?.taskId !== undefined || scope?.changeId !== undefined) return;
      if (scope?.turnId !== undefined && scope.turnId !== state.activeEveTurnId) return;
      if (data.kind !== undefined && scope?.turnId === undefined) return;
      appendStreamingMessage(state, data);
      await publishDesiredRender(ctx);
    },

    "content.completed"({ data, scope }, ctx) {
      const state = ctx.channel.state;
      const turnId = part(ctx.view, data.partId)?.turnId ?? scope?.turnId;
      if (!turnId || turnId !== state.activeEveTurnId || scope?.taskId !== undefined) return;
      completeStreamingMessage(state, data);
    },

    "model.retried"({ data }, ctx) {
      const state = ctx.channel.state;
      const turnId = state.activeEveTurnId;
      if (!turnId || !runs(ctx.view, { turnId }).some((run) => run.runId === data.runId)) return;
      state.blocks = state.blocks.filter((block) => block.complete);
    },

    async "call.requested"({ data }, ctx) {
      const state = ctx.channel.state;
      if (call(ctx.view, data.callId)?.turnId !== state.activeEveTurnId) return;
      if (data.capability.kind === "tool" && data.capability.name === "alexandria")
        markAlexandriaRequested(state);
      if (!showsActivity(data.capability)) return;
      state.activity = describeCall(data.capability);
      await publishDesiredRender(ctx);
    },

    async "call.settled"({ data }, ctx) {
      const tool = call(ctx.view, data.callId);
      if (!tool || tool.turnId !== ctx.channel.state.activeEveTurnId) return;
      if (tool.kind === "tool" && tool.name === "alexandria" && data.outcome === "completed") {
        const output =
          data.outputOf === undefined
            ? data.output
            : callOutputSource(ctx.view, data.callId)?.output;
        acceptAlexandriaResult(ctx.channel.state, output);
      }
      ctx.channel.state.activity = "";
      await publishDesiredRender(ctx);
    },

    async "interaction.opened"({ data }, ctx) {
      const state = ctx.channel.state;
      const opened = interaction(ctx.view, data.interactionId);
      if (opened?.status !== "open" || opened.turnId !== state.activeEveTurnId) return;
      if (data.request.kind === "sign-in") {
        await openSignIn(state, data);
      } else {
        const applied = await applyInputRequests({
          state,
          requests: [data],
          view: ctx.view,
          userId: state.requesterId,
          sessionId: ctx.session.id,
          approvalPolicies: approvalPolicyStore,
        });
        if (Result.isError(applied)) {
          warnFailure("prepare Discord input request", applied.error);
          return;
        }
      }
      await publishDesiredRender(ctx, true);
    },

    async "interaction.settled"({ data }, ctx) {
      const state = ctx.channel.state;
      if (interaction(ctx.view, data.interactionId)?.turnId !== state.activeEveTurnId) return;
      await closeInteraction(state, data.interactionId);
      state.activity =
        state.pendingInputRequestIds.length || state.renderAuthorizations.length
          ? "waiting for input…"
          : "thinking…";
      await publishDesiredRender(ctx, true);
    },

    async "response.settled"({ data }, ctx) {
      if (data.outcome !== "applied" && ctx.channel.state.renderInputRequests.length > 0) {
        await publishDesiredRender(ctx, true);
      }
    },

    async "turn.paused"({ data }, ctx) {
      const state = ctx.channel.state;
      if (data.turnId !== state.activeEveTurnId) return;
      state.activity = "waiting for input…";
      await publishDesiredRender(ctx, true);
    },

    async "turn.settled"({ data }, ctx) {
      if (data.turnId !== ctx.channel.state.activeEveTurnId) return;
      await settleAndNotifyParked(ctx, data.turnId, data.outcome);
    },

    async "session.ended"({ data }, ctx) {
      if (data.outcome !== "failed") return;
      const turnId = ctx.channel.state.activeEveTurnId ?? `session:${ctx.session.id}`;
      await settleAndNotifyParked(ctx, turnId, "failed");
    },
  },
});

const turnTokensSchema = storedInt.pipe(z.int().positive());

async function turnFooter(ctx: EventContext, turnId: string): Promise<string> {
  const { turnStartedAt } = ctx.channel.state;
  const counter = await Result.tryPromise({
    try: () => redis.get(turnTokenKey(ctx.session.id, turnId)),
    catch: (cause) =>
      new Transient({ operation: "read turn token usage", detail: messageOf(cause) }),
  });
  if (Result.isError(counter)) warnFailure("read turn token usage", counter.error);
  // The current commit can include usage that the Redis accounting hook has yet to see.
  const tools = calls(ctx.view, { turnId });
  let observed = 0;
  for (const { usage } of [...runs(ctx.view, { turnId }), ...tools]) {
    if (usage !== undefined) observed += usage.inputTokens + usage.outputTokens;
  }
  const recorded = Result.isOk(counter)
    ? turnTokensSchema.safeParse(counter.value).data
    : undefined;
  const tokens = Math.max(observed, recorded ?? 0);
  return renderFooter({
    referenceId: ctx.session.id.slice(-8),
    durationMs: turnStartedAt === undefined ? undefined : Date.now() - turnStartedAt,
    tokens: tokens > 0 ? tokens : undefined,
    alexandria: ctx.channel.state.alexandria === "read",
    toolCalls: tools.filter(showsActivity).length,
  });
}

function publicFailureFooter(prefix: string, fallbackReference: string): string {
  const reference = (currentTraceId() ?? fallbackReference).slice(-8);
  return `${prefix} — reference ${reference}`;
}

function warnFailure(operation: string, error: unknown): void {
  const serialized = serializeError(error);
  console.warn(`${operation}: ${serialized.tag}: ${serialized.message}`);
}

/** Publish the terminal render and release its dispatch in one compare-and-set. */
async function settleAndNotifyParked(
  ctx: EventContext,
  eveTurnId: string,
  outcome: TurnOutcome,
): Promise<void> {
  const state = ctx.channel.state;
  if (state.renderSettled) return;
  const continuationKey = state.threadId ?? state.channelId;
  const messageId = state.activeMessageId;
  const dispatchId = state.activeDispatchId;
  if (!continuationKey || !messageId || !dispatchId || !eveTurnId) return;

  const payload: ParkedPayload = {
    continuationKey,
    sessionId: ctx.session.id,
    messageId,
    dispatchId,
    eveTurnId,
  };
  const terminal = terminalPresentation(state, outcome, failure(ctx.view, eveTurnId));
  const intent: RenderIntent = {
    ...payload,
    ...terminal,
    revision: state.renderRevision + 1,
    footer:
      terminal.phase === "failed"
        ? publicFailureFooter("something went wrong", eveTurnId)
        : await turnFooter(ctx, eveTurnId),
    traceparent: currentTraceparent(),
    authoredAt: new Date().toISOString(),
  };

  const settled = await renderPublisher.settleAndPark(intent, payload);
  if (Result.isError(settled)) {
    warnFailure("settle Discord render", settled.error);
    return;
  }
  if (settled.value === undefined) return;
  state.renderRevision = settled.value;
  state.renderSettled = true;
  await notifyParked(payload);
}

/** The recovery sweep can consume the durable markers even when this wakeup fails. */
async function notifyParked(payload: ParkedPayload): Promise<void> {
  const botUrl = await resolveBotBaseUrl(redis, env.BOT_URL);
  if (Result.isError(botUrl)) {
    warnFailure("resolve Discord callback", botUrl.error);
    return;
  }
  const response = await Result.tryPromise({
    try: () =>
      fetch(new URL(BOT_ROUTES.parked, botUrl.value), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.BOT_INGRESS_SECRET}`,
          ...traceHeaders(),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      }),
    catch: (cause) =>
      new Transient({ operation: "send Discord callback", detail: messageOf(cause) }),
  });
  if (Result.isError(response)) warnFailure("send Discord callback", response.error);
  else if (!response.value.ok) console.warn(`Discord callback returned ${response.value.status}`);
}
