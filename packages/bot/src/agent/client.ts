/**
 * @fileoverview Discord bot HTTP client for the agent.
 *
 * Repeat a request only when the agent can resolve the same operation.
 * An ambiguous message admission could start a second turn. A second steer
 * could stop a newer turn. Each gets one attempt.
 * Interaction retries reuse the Discord interaction ID to recover the same receipt.
 */

import {
  EXECUTION_GENERATION_HEADER,
  EXECUTION_PROBE_ROUTE,
  executionProbeSchema,
} from "@repo/shared/conversations";
import { httpStatusOf, messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { noRetry, quickRetry, retryResult, type RetryPolicy } from "@repo/shared/result/retry";
import {
  cancelResponseSchema,
  decodeStreamToken,
  WIRE_ROUTES,
  wireResponseSchema,
  type CancelRequestPayload,
  type CancelResponse,
  type DeliveryPayload,
  type InteractionPayload,
  type RenderArtifact,
  type ResetRequestPayload,
  type SteerRequestPayload,
  type WireResponse,
} from "@repo/shared/wire";
import { Result } from "better-result";
import { z } from "zod";

import { activeTraceparent } from "../framework/observability.ts";
import { isDeploymentOrigin } from "./execution-targets.ts";

export type AgentError = Transient | UpstreamError;

type AgentRequestPayload =
  | CancelRequestPayload
  | DeliveryPayload
  | InteractionPayload
  | ResetRequestPayload
  | SteerRequestPayload;

type AgentAck = Omit<Extract<WireResponse, { readonly ok: true }>, "ok">;

interface AgentClientDeps {
  readonly baseUrl: string;
  readonly secret: string;
  readonly continuationKey: string;
  readonly generation?: string;
  readonly protectionBypass?: string | undefined;
}

/** The deployment checks the generation again at ingress, after any concurrent reset. */
function requestHeaders(deps: AgentClientDeps) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Authorization: `Bearer ${deps.secret}`,
  });
  if (deps.protectionBypass && isDeploymentOrigin(deps.baseUrl))
    headers.set("x-vercel-protection-bypass", deps.protectionBypass);
  if (deps.generation !== undefined) headers.set(EXECUTION_GENERATION_HEADER, deps.generation);
  return headers;
}

function upstream(status: number, detail: string): UpstreamError {
  return new UpstreamError({ service: "agent", status, detail });
}

/** A proxy can echo request headers. Filter credentials before logging or truncating its response. */
function safeDetail(deps: AgentClientDeps, detail: string) {
  if (
    detail.includes(deps.secret) ||
    (deps.protectionBypass && detail.includes(deps.protectionBypass))
  )
    return "Agent response contained a credential";
  return detail;
}

function transportError(operation: string, deps: AgentClientDeps) {
  return (cause: unknown): AgentError => {
    const status = httpStatusOf(cause);
    const detail = safeDetail(deps, messageOf(cause));
    return status !== undefined && status < 500
      ? upstream(status, detail)
      : new Transient({ operation, detail });
  };
}

/** Classify by status even if the agent connection drops during the error body. */
async function errorFor(
  response: Response,
  operation: string,
  deps: AgentClientDeps,
): Promise<AgentError> {
  const body = await Result.tryPromise({
    try: () => response.text(),
    catch: transportError(operation, deps),
  });
  const detail = safeDetail(
    deps,
    Result.isOk(body) && body.value ? body.value : response.statusText,
  ).slice(0, 512);
  return response.status >= 500
    ? new Transient({ operation, detail })
    : upstream(response.status, detail);
}

type ReplyDecoder<T> = (value: unknown, status: number) => Result<T, AgentError>;

async function readReply<T>(
  response: Response,
  operation: string,
  decode: ReplyDecoder<T>,
  deps: AgentClientDeps,
): Promise<Result<T, AgentError>> {
  if (!response.ok) return Result.err(await errorFor(response, operation, deps));
  const body = await Result.tryPromise({
    try: async (): Promise<unknown> => response.json(),
    catch: transportError(operation, deps),
  });
  if (Result.isError(body)) return body;
  const wire = wireResponseSchema.safeParse(body.value);
  if (wire.success && !wire.data.ok) {
    return Result.err(
      upstream(response.status, safeDetail(deps, `${wire.data.tag}: ${wire.data.message}`)),
    );
  }
  return decode(body.value, response.status);
}

async function fetchArtifact(
  deps: AgentClientDeps,
  artifact: RenderArtifact,
  dispatchId: string,
): Promise<Result<Buffer, AgentError>> {
  const operation = "agent.artifact";
  const response = await Result.tryPromise({
    try: () =>
      fetch(new URL(WIRE_ROUTES.artifact, deps.baseUrl), {
        method: "POST",
        headers: requestHeaders(deps),
        body: JSON.stringify({ id: artifact.id, dispatchId }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      }),
    catch: transportError(operation, deps),
  });
  if (Result.isError(response)) return response;
  if (!response.value.ok) return Result.err(await errorFor(response.value, operation, deps));
  const body = await Result.tryPromise({
    try: async () => Buffer.from(await response.value.arrayBuffer()),
    catch: transportError(operation, deps),
  });
  if (Result.isError(body)) return body;
  if (body.value.length !== artifact.bytes)
    return Result.err(upstream(502, "Artifact size differs from its render intent"));
  return body;
}

/** Bind the agent origin and credential once, then enforce each route's retry policy. */
export function createAgentClient(deps: AgentClientDeps) {
  const post = async <T>(
    route: string,
    payload: AgentRequestPayload,
    operation: string,
    policy: RetryPolicy<AgentError>,
    decode: ReplyDecoder<T>,
  ): Promise<Result<T, AgentError>> => {
    const request = Result.try({
      try: () => {
        const headers = requestHeaders(deps);
        const explicit = "traceparent" in payload ? payload.traceparent : undefined;
        const traceparent = explicit ?? activeTraceparent();
        if (traceparent !== undefined) headers.set("traceparent", traceparent);
        return { url: new URL(route, deps.baseUrl), headers, body: JSON.stringify(payload) };
      },
      catch: transportError(operation, deps),
    });
    if (Result.isError(request)) return request;
    const { url, headers, body } = request.value;
    return retryResult(async () => {
      const response = await Result.tryPromise({
        try: () =>
          fetch(url, {
            method: "POST",
            headers,
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          }),
        catch: transportError(operation, deps),
      });
      if (Result.isError(response)) return response;
      return readReply(response.value, operation, decode, deps);
    }, policy);
  };

  return {
    baseUrl: deps.baseUrl,
    probe: () =>
      post(
        EXECUTION_PROBE_ROUTE,
        { continuationKey: deps.continuationKey },
        "agent.execution",
        noRetry,
        decodeProbe,
      ),
    fetchArtifact: (artifact: RenderArtifact, dispatchId: string) =>
      fetchArtifact(deps, artifact, dispatchId),

    sendMessage: (payload: DeliveryPayload) =>
      post(WIRE_ROUTES.message, payload, "agent.message", noRetry, decodeSessionAck),

    sendInteraction: (payload: InteractionPayload) =>
      post(WIRE_ROUTES.interaction, payload, "agent.interaction", quickRetry, decodeSessionAck),

    /** Mint a fresh stream credential per connection. Delegations may outlive a token. */
    streamToken: () =>
      post(
        WIRE_ROUTES.streamToken,
        { continuationKey: deps.continuationKey },
        "agent.stream-token",
        quickRetry,
        decodeToken,
      ),

    sendReset: (payload: ResetRequestPayload) =>
      post(WIRE_ROUTES.reset, payload, "agent.reset", quickRetry, decodeCommandAck),

    sendSteer: (payload: SteerRequestPayload) =>
      post(WIRE_ROUTES.steer, payload, "agent.steer", noRetry, decodeCommandAck),

    sendCancel: (payload: CancelRequestPayload) =>
      post(WIRE_ROUTES.cancel, payload, "agent.cancel", quickRetry, decodeCancelAck),
  };
}

function decodeProbe(value: unknown) {
  const parsed = executionProbeSchema.safeParse(value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(upstream(502, "invalid execution ownership response"));
}

function decodeCancelAck(value: unknown): Result<CancelResponse, AgentError> {
  const parsed = cancelResponseSchema.safeParse(value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(upstream(502, "invalid task cancellation acknowledgment"));
}

function decodeToken(value: unknown): Result<string, AgentError> {
  const token = decodeStreamToken(value);
  return Result.isOk(token)
    ? Result.ok(token.value.token)
    : Result.err(upstream(502, "stream token response was malformed"));
}

function decodeSessionAck(value: unknown, status: number): Result<AgentAck, AgentError> {
  const parsed = wireResponseSchema.safeParse(value);
  if (!parsed.success || !parsed.data.ok)
    return Result.err(upstream(status, "response did not match the wire contract"));
  return Result.ok({
    sessionId: parsed.data.sessionId,
    continuationToken: parsed.data.continuationToken,
  });
}

/** Reset and steer acknowledge commands without a session or continuation token. */
const commandAckSchema = z.object({ ok: z.literal(true), status: z.string().optional() });

function decodeCommandAck(value: unknown, status: number): Result<undefined, AgentError> {
  return commandAckSchema.safeParse(value).success
    ? Result.ok(undefined)
    : Result.err(upstream(status, "response did not match the wire contract"));
}

export type AgentClient = ReturnType<typeof createAgentClient>;
