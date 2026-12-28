/** @fileoverview Retry a lost Stop receipt through the routed client and a loopback agent. */
import { afterAll, expect, mock } from "bun:test";

import {
  EXECUTION_GENERATION_HEADER,
  type ConversationStore,
  type ExecutionIdentity,
} from "@repo/shared/conversations";
import { closeRedis } from "@repo/shared/redis";
import {
  decodeCancelRequestPayload,
  WIRE_ROUTES,
  type CancelRequestPayload,
} from "@repo/shared/wire";
import { Result } from "better-result";

import { cancelDiscordTask } from "../../../agents/agent/lib/discord/cancellation.ts";
import { createExecutionBridge } from "../../../agents/agent/lib/discord/execution-bridge.ts";
import { prepareCancellation } from "../../../shared/src/conversations/test-cancellation.ts";
import { conversationFixture, redisTest } from "../../../shared/src/conversations/test-redis.ts";
import { createCancellationQueue } from "../utils/conversation/cancel.ts";
import { originHash } from "./execution-targets.ts";
import { createRoutedAgentClient } from "./routed-client.ts";

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

const secret = "cancel-test-secret";

function deployment(store: ConversationStore) {
  const attempts: { generation: string | undefined; payload: CancelRequestPayload }[] = [];
  const cancel = mock((id: string, options: { turnId: string }) =>
    Promise.resolve({
      sessionId: id,
      deliveryId: options.turnId + "-receipt",
    }),
  );
  let owner: ExecutionIdentity | undefined;
  const bridge = createExecutionBridge({ store, identity: () => owner, requireRouting: true });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        URL.parse(request.url)?.pathname !== WIRE_ROUTES.cancel ||
        request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + secret
      )
        return new Response("unauthorized", { status: 401 });
      const raw = await Result.tryPromise(async (): Promise<unknown> => request.json());
      if (Result.isError(raw)) return new Response("invalid JSON", { status: 400 });
      const decoded = decodeCancelRequestPayload(raw.value);
      if (Result.isError(decoded)) return new Response("invalid command", { status: 400 });
      const payload = decoded.value;
      const allowed = await bridge.guardTask(request, payload);
      if (Result.isError(allowed) || !allowed.value) return new Response("denied", { status: 409 });
      attempts.push({
        generation: request.headers.get(EXECUTION_GENERATION_HEADER) ?? undefined,
        payload,
      });
      const result = await cancelDiscordTask(
        store.cancellations,
        (id) => ({
          id,
          getTurnState: async () => ({
            status: "paused",
            waitingOn: ["approval"],
            caller: { id: payload.principal.userId, type: "user" },
            turnId: payload.eveTurnId,
          }),
          cancel: (options) => cancel(id, options),
        }),
        payload,
      );
      if (Result.isError(result) || attempts.length === 1)
        return new Response("lost reply", { status: 503 });
      return Response.json(result.value);
    },
  });
  const origin = server.url.origin;
  return {
    attempts,
    cancel,
    origin,
    connect(identity: ExecutionIdentity) {
      owner = identity;
      return createRoutedAgentClient({
        secret,
        store,
        config: {
          current: identity.id,
          legacy: identity.id,
          targets: [
            {
              identity,
              origin,
              enabled: true,
              capabilities: ["session-affinity-v1"],
            },
          ],
        },
      });
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

redisTest(
  "lost Stop replies retry the same pinned command without cancelling twice or closing approvals",
  async () => {
    await using fixture = conversationFixture();
    const { store } = fixture;
    await using agent = deployment(store);
    const { binding, payload, dispatchId, intent } = await prepareCancellation(
      fixture,
      originHash(agent.origin),
    );
    const direct = createRoutedAgentClient({ store, secret, baseUrl: agent.origin });
    expect(await direct.supportsCancel(payload)).toBe(false);
    expect(await direct.sendCancel(payload)).toEqual(
      Result.ok({ ok: true, status: "unsupported" }),
    );
    expect(agent.attempts).toEqual([]);
    const eve = agent.connect(binding.identity);
    expect(await eve.supportsCancel(payload)).toBe(true);
    const reporter = { emit: () => undefined, captureDefect: () => undefined };
    const queue = createCancellationQueue({ eve, store, reporter }, () => false);
    expect(await queue.request(payload)).toBe("accepted");
    const expected = { generation: binding.generation, payload };
    expect(agent.attempts).toEqual([expected, expected]);
    expect(agent.cancel.mock.calls).toEqual([[payload.sessionId, { turnId: payload.eveTurnId }]]);
    expect(await store.cancellations.pending()).toEqual([]);
    expect(await store.renders.intent(dispatchId)).toEqual(Result.ok({ ...intent, revision: 3 }));
  },
);
