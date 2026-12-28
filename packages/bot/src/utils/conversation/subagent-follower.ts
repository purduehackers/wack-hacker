/**
 * @fileoverview The bot keeps a delegated turn alive while the parent waits.
 * The dispatch owner supplies credentials and the applicable stream protocol.
 * Each child reports its own progress. Only the bot updates the projection.
 */

import type { Delegation } from "@repo/shared/conversations";
import { messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import { sliceText } from "@repo/shared/text";
import { Client } from "eve/client";
import type { ClientAgentSession, ClientSession, SessionStreamEvent } from "eve/client";
import { z } from "zod";

import type { AgentClient, AgentError } from "../../agent/client.ts";
import { readLegacyStream, type StreamSource } from "../../agent/execution-stream.ts";
import type { ConversationFlowDeps } from "./types.ts";

const MAX_LINE = 200;
/** Bound the number of nested sockets a delegation can open. */
const MAX_DEPTH = 3;

interface FollowDeps {
  readonly eve: StreamSource;
  readonly store: {
    readonly delivery: Pick<ConversationFlowDeps["store"]["delivery"], "refreshTurn">;
  };
  readonly reporter: Pick<ConversationFlowDeps["reporter"], "emit">;
}

interface Following {
  readonly deps: FollowDeps;
  readonly dispatchId: string;
  readonly continuationKey: string;
  readonly controller: AbortController;
  readonly since: number;
  readonly onLine: () => Promise<void>;
  readers: number;
}

const running = new Map<string, Following>();
const progress = new Map<string, string>();

/** Keep the latest line across paints until the delivery ends. */
export function subagentProgress(dispatchId: string): string | undefined {
  return progress.get(dispatchId);
}

const text = z.string();

/** Show public activity only. Per-token updates would flood the lease writer. */
function summarize(subagent: string, event: SessionStreamEvent): string {
  switch (event.type) {
    case "child.opened":
      return `${event.data.name} started`;
    case "call.requested": {
      const { capability } = event.data;
      if (capability.hidden || capability.kind === "control") return "";
      if (capability.kind === "skill") return `${subagent}: loading a skill`;
      if (capability.kind !== "tool" && capability.kind !== "agent") return "";
      return `${subagent}: ${capability.label ?? capability.name}`;
    }
    case "content.completed": {
      if (event.data.kind !== "text" || event.data.interrupted) return "";
      const value = text.safeParse(event.data.value).data;
      return value ? `${subagent}: ${value}` : "";
    }
    case "task.ended":
      return `${subagent}: task ${event.data.outcome}`;
    default:
      return "";
  }
}

interface Stream {
  readonly name: string;
  readonly depth: number;
  readonly session:
    | ClientSession
    | ClientAgentSession
    | { id: string; legacy: Pick<AgentClient, "baseUrl" | "streamToken"> };
}

/** Refresh the lease before adopting children or painting progress. */
async function progressLine(
  follow: Following,
  stream: Stream,
  at: string,
  summary: string,
  child?: () => Stream,
) {
  const { deps, dispatchId, continuationKey, controller, onLine } = follow;
  if (controller.signal.aborted || !summary) return;
  // Only the parent includes earlier turns. A child can run on a different clock.
  if (stream.depth === 0) {
    const when = Date.parse(at);
    if (!Number.isFinite(when) || when < follow.since) return;
  }
  const held = await deps.store.delivery.refreshTurn(continuationKey, dispatchId);
  if (controller.signal.aborted) return;
  if (!held) {
    stopFollowing(dispatchId);
    return;
  }
  progress.set(dispatchId, sliceText(summary, MAX_LINE));
  if (child && stream.depth < MAX_DEPTH) void launch(follow, child());
  await onLine();
}

async function readStream(follow: Following, stream: Stream): Promise<Result<void, AgentError>> {
  const { signal } = follow.controller;
  const { session, name, depth } = stream;
  if ("legacy" in session) {
    return readLegacyStream(session.legacy, session.id, name, signal, ({ text, at, child }) =>
      progressLine(
        follow,
        stream,
        at,
        text,
        child &&
          (() => ({
            name: child.name,
            session: { legacy: session.legacy, id: child.id },
            depth: depth + 1,
          })),
      ),
    );
  }
  for await (const event of session.stream({ signal, startIndex: 0 })) {
    if (signal.aborted || event.type === "session.ended") break;
    // Eve verifies the child relationship through the parent deployment.
    const child =
      event.type === "child.opened"
        ? () => ({
            session: session.agent(event),
            name: event.data.name,
            depth: depth + 1,
          })
        : undefined;
    await progressLine(follow, stream, event.meta.at, summarize(name, event), child);
  }
  return Result.ok(undefined);
}

async function openRoot(
  follow: Following,
  delegation: Delegation,
): Promise<Result<void, AgentError>> {
  const { continuationKey, dispatchId, deps } = follow;
  const access = await deps.eve.streamAccess({ continuationKey, dispatchId });
  if (Result.isError(access)) return access;
  if (follow.controller.signal.aborted) return Result.ok(undefined);
  const { client, runtime } = access.value;
  const { name, sessionId } = delegation;
  if (runtime === "eve-0.31.3")
    return readStream(follow, {
      session: { id: sessionId, legacy: client },
      name,
      depth: 0,
    });
  if (runtime !== "eve-1.29.0")
    return Result.err(
      new UpstreamError({
        service: "Eve stream",
        status: 502,
        detail: "Unsupported execution runtime",
      }),
    );
  // A delegation can outlive its credential. Mint OIDC at the same origin on every connection.
  const sdk = new Client({
    baseUrl: client.baseUrl,
    auth: {
      vercelOidc: {
        token: async () => {
          const minted = await client.streamToken();
          if (Result.isOk(minted)) return minted.value;
          // The SDK checks the signal after resolving auth. Stop before it can send an anonymous request.
          if (running.get(dispatchId) === follow) {
            stopFollowing(dispatchId);
            reportFailure(follow, sessionId, minted.error);
          }
          return "";
        },
      },
    },
    redirect: "manual",
  });
  return readStream(follow, {
    session: sdk.sessions.attach(sessionId, { streamIndex: 0 }),
    name,
    depth: 0,
  });
}

function reportFailure(follow: Following, sessionId: string, failure: AgentError) {
  follow.deps.reporter.emit({
    op: "agent.render.follow-subagent",
    status: "error",
    errorTag: "FollowFailed",
    errorMessage: failure.message,
    attributes: { dispatchId: follow.dispatchId, sessionId },
  });
}

/** Keep the controller available until the last descendant disconnects. */
async function launch(follow: Following, stream: Stream | Delegation): Promise<void> {
  follow.readers += 1;
  const observed = Result.flatten(
    await Result.tryPromise({
      try: () => ("session" in stream ? readStream(follow, stream) : openRoot(follow, stream)),
      catch: (cause) => new Transient({ operation: "follow subagent", detail: messageOf(cause) }),
    }),
  );
  follow.readers -= 1;
  if (follow.readers === 0 && running.get(follow.dispatchId) === follow)
    running.delete(follow.dispatchId);
  if (Result.isError(observed) && !follow.controller.signal.aborted) {
    reportFailure(
      follow,
      "session" in stream ? stream.session.id : stream.sessionId,
      observed.error,
    );
  }
}

/** Repeated sweeps must share one set of streams and lease refreshes. */
export function followSubagent(
  deps: FollowDeps,
  dispatchId: string,
  continuationKey: string,
  delegation: Delegation,
  onLine: () => Promise<void>,
): void {
  if (running.has(dispatchId)) return;
  const following: Following = {
    deps,
    dispatchId,
    continuationKey,
    controller: new AbortController(),
    since: Date.parse(delegation.startedAt),
    onLine,
    readers: 0,
  };
  running.set(dispatchId, following);
  void launch(following, delegation);
}

/** Stop the entire tree when its delivery loses the turn. */
export function stopFollowing(dispatchId: string): void {
  running.get(dispatchId)?.controller.abort();
  running.delete(dispatchId);
  progress.delete(dispatchId);
}

/** Release all sockets and transient progress during bot shutdown. */
export function stopAllFollowers(): void {
  for (const following of running.values()) following.controller.abort();
  running.clear();
  progress.clear();
}
