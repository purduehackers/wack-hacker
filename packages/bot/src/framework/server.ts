/**
 * @fileoverview Serve gateway health and authenticated agent callbacks.
 * Supervisors use HTTP status to detect a stalled bot. Keep returning 503 until the gateway connects and recovery finishes.
 */

import { bearerMatches } from "@repo/shared/bearer";
import type { HealthReport } from "@repo/shared/bot/health";
import {
  BOT_ROUTES,
  decodeParkedPayload,
  decodeRenderWakePayload,
  decodeScheduledFirePayload,
} from "@repo/shared/wire";
import { Result } from "better-result";
import type { Client } from "discord.js";

import type { ConversationFlow } from "../utils/conversation/types.ts";
import { onShutdown } from "./lifecycle.ts";
import { continueTrace, traceOperation } from "./observability.ts";

function healthOf(client: Client, operationalReady: boolean): HealthReport {
  const ready = client.isReady() && operationalReady;
  const readyAt = client.readyTimestamp;
  const ping = client.ws.ping;
  return {
    ready,
    websocketPingMs: Number.isFinite(ping) ? Math.round(ping) : -1,
    // discord.js reports "never ready" as null.
    uptimeSeconds: ready && readyAt !== null ? Math.floor((Date.now() - readyAt) / 1_000) : 0,
  };
}

type ConversationSink = Pick<ConversationFlow, "wake" | "admitSchedule">;

interface ServerDeps {
  readonly port: number;
  readonly client: Client;
  readonly conversations: ConversationSink;
  readonly ingressSecret: string;
  /** Recovery, handlers and schedules must all finish startup before this returns true. */
  readonly operationalReady: () => boolean;
}

async function handleRequestInTrace(
  request: Request,
  pathname: string,
  deps: ServerDeps,
): Promise<Response> {
  if (pathname === BOT_ROUTES.health) {
    const report = healthOf(deps.client, deps.operationalReady());
    return Response.json(report, { status: report.ready ? 200 : 503 });
  }
  if (
    pathname !== BOT_ROUTES.parked &&
    pathname !== BOT_ROUTES.render &&
    pathname !== BOT_ROUTES.scheduled
  ) {
    return new Response("not found", { status: 404 });
  }
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!bearerMatches(request.headers.get("authorization") ?? undefined, deps.ingressSecret)) {
    return new Response("unauthorized", { status: 401 });
  }

  const body = await Result.tryPromise(() => request.json());
  if (Result.isError(body)) {
    return Response.json({ ok: false, issues: ["invalid JSON"] }, { status: 400 });
  }

  if (pathname === BOT_ROUTES.parked) return handleParked(body.value, deps.conversations);
  if (pathname === BOT_ROUTES.render) return handleRender(body.value, deps.conversations);
  return handleScheduled(body.value, deps.conversations);
}

/** Route one health probe or authenticated callback without opening a listening socket. */
export async function handleRequest(request: Request, deps: ServerDeps): Promise<Response> {
  const address = URL.parse(request.url);
  if (!address) return new Response("invalid URL", { status: 400 });
  const { pathname } = address;
  const traceparent = request.headers.get("traceparent") ?? undefined;
  if (traceparent === undefined) return handleRequestInTrace(request, pathname, deps);
  return continueTrace(traceparent, () =>
    traceOperation("bot.internal.request", () => handleRequestInTrace(request, pathname, deps), {
      "http.request.method": request.method,
      "url.path": pathname,
    }),
  );
}

/** The queue waits for the durable final render outcome. A parked callback only wakes the router. */
function handleParked(body: unknown, conversations: ConversationSink): Response {
  const decoded = decodeParkedPayload(body);
  if (Result.isError(decoded)) {
    return Response.json({ ok: false, issues: decoded.error.issues }, { status: 400 });
  }

  conversations.wake({
    dispatchId: decoded.value.dispatchId,
    continuationKey: decoded.value.continuationKey,
  });
  return Response.json({ ok: true });
}

function handleRender(body: unknown, conversations: ConversationSink): Response {
  const decoded = decodeRenderWakePayload(body);
  if (Result.isError(decoded)) {
    return Response.json({ ok: false, issues: decoded.error.issues }, { status: 400 });
  }
  conversations.wake({ dispatchId: decoded.value.dispatchId });
  return Response.json({ ok: true }, { status: 202 });
}

/** Let the scheduler retry an admission failure but reject malformed requests permanently. */
async function handleScheduled(body: unknown, conversations: ConversationSink): Promise<Response> {
  const decoded = decodeScheduledFirePayload(body);
  if (Result.isError(decoded)) {
    return Response.json({ ok: false, issues: decoded.error.issues }, { status: 400 });
  }

  const admitted = await Result.tryPromise(() => conversations.admitSchedule(decoded.value));
  const outcome = Result.flatten(admitted);
  if (Result.isError(outcome)) {
    console.error("scheduled fire could not enter the agent router", outcome.error);
    return Response.json(
      { ok: false, message: "scheduled fire was not accepted" },
      { status: 503 },
    );
  }
  return Response.json({ ok: true }, { status: 202 });
}

interface RunningServer {
  /** Bun picks a free port when the caller requests port 0. */
  readonly port: number;
  readonly stop: () => Promise<void>;
}

/** Start the health server and register its shutdown hook. */
export function startServer(deps: ServerDeps): RunningServer {
  const server = Bun.serve({
    port: deps.port,
    fetch: (request) => handleRequest(request, deps),
  });

  const stop = async () => {
    await server.stop(true);
  };
  onShutdown("http-server", stop);

  // This server always binds TCP. Unix sockets can omit the port in Bun's API.
  const port = server.port ?? deps.port;
  console.info(`health server listening on :${port}${BOT_ROUTES.health}`);
  return { port, stop };
}
