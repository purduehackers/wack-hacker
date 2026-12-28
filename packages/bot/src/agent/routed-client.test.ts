/** @fileoverview Exercise both sides of the deployment bridge over loopback with real queue transitions. */
import { afterAll, expect, spyOn } from "bun:test";
import { createHash } from "node:crypto";

import {
  EXECUTION_GENERATION_HEADER,
  EXECUTION_PROBE_ROUTE,
  type ConversationStore,
  type ExecutionIdentity,
} from "@repo/shared/conversations";
import { closeRedis } from "@repo/shared/redis";
import { WIRE_ROUTES, type DeliveryPayload, type MessagePayload } from "@repo/shared/wire";
import { panic, Result } from "better-result";
import { z } from "zod";

import { createExecutionBridge } from "../../../agents/agent/lib/discord/execution-bridge.ts";
import { dispatchExecutionKey, executionKey } from "../../../shared/src/conversations/keys.ts";
import { conversationFixture, redisTest } from "../../../shared/src/conversations/test-redis.ts";
import { submitMessage } from "../utils/conversation/queue.ts";
import { parseExecutionTargets } from "./execution-targets.ts";
import { createRoutedAgentClient } from "./routed-client.ts";

const secret = "routing-test-secret";
const principal = {
  userId: "100000000000000003",
  username: "tester",
  nickname: "Tester",
  memberRoles: [],
};
const artifact = {
  id: "b".repeat(32),
  filename: "chart.png",
  mediaType: "image/png",
  bytes: 5,
  sha256: createHash("sha256").update("chart").digest("hex"),
};
const artifactRequest = z.strictObject({ id: z.literal(artifact.id), dispatchId: z.uuid() });
const requestAddress = z.object({
  continuationKey: z.string(),
  dispatchId: z.uuid().optional(),
  messageId: z.string().optional(),
});

function message(continuationKey = "200000000000000001"): MessagePayload {
  return {
    continuationKey,
    kind: "mention",
    content: "Inspect the attachment",
    messageId: "100000000000000002",
    principal,
    channel: { id: continuationKey, name: "test" },
    attachments: [
      { url: "https://cdn.discordapp.com/attachments/test.txt", filename: "test.txt", size: 12 },
    ],
  };
}

function delivery(continuationKey?: string): DeliveryPayload {
  return { ...message(continuationKey), dispatchId: crypto.randomUUID() };
}

/** Simulate ingress only for real queue claims. Transport tests also submit standalone payloads. */
async function acknowledge(
  store: ConversationStore,
  address: z.output<typeof requestAddress>,
  generation: string | undefined,
  sessionId: string,
) {
  const { continuationKey, dispatchId, messageId } = address;
  if (!dispatchId || !messageId) return false;
  const ingress = await store.delivery.markLive(continuationKey, dispatchId, messageId);
  if (ingress.status !== "start") return ingress.status === "stale";
  const confirmed = generation
    ? await store.execution.confirmSession(
        continuationKey,
        dispatchId,
        generation,
        sessionId,
        messageId,
      )
    : await store.delivery.confirmSession(continuationKey, dispatchId, messageId, sessionId);
  await store.delivery.releaseIngress(continuationKey, ingress.attempt);
  return confirmed;
}

/** Keep artifacts independent of the active session so older frames can complete after reset. */
async function loadArtifact(
  request: Request,
  body: unknown,
  store: ConversationStore,
  bridge: ReturnType<typeof createExecutionBridge>,
) {
  const parsed = artifactRequest.safeParse(body);
  if (!parsed.success) return new Response("invalid artifact", { status: 400 });
  const { dispatchId } = parsed.data;
  const target = await store.renders.target(dispatchId);
  if (Result.isError(target) || !target.value)
    return new Response("missing target", { status: 404 });
  const allowed = await bridge.guardArtifact(request, dispatchId, target.value.continuationKey);
  return Result.isError(allowed)
    ? new Response("artifact denied", { status: allowed.error.status })
    : new Response("chart");
}

function deployment(store: ConversationStore, identity: ExecutionIdentity, requireRouting = true) {
  const sessions = new Map<string, { id: string }>();
  const calls: Array<{ route: string; generation: string | undefined }> = [];
  const paths: string[] = [];
  const bridge = createExecutionBridge({ store, identity: () => identity, requireRouting });
  const failures: Response[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const route = URL.parse(request.url)?.pathname ?? "";
      paths.push(route);
      if (request.method !== "POST" || request.headers.get("authorization") !== "Bearer " + secret)
        return new Response("unauthorized", { status: 401 });
      if (route === EXECUTION_PROBE_ROUTE) {
        const failure = failures.shift();
        if (failure) return failure;
        return bridge.probe(request, async (address) => sessions.get(address));
      }
      const parsed = await Result.tryPromise(async (): Promise<unknown> => request.json());
      if (Result.isError(parsed)) return new Response("invalid JSON", { status: 400 });
      const generation = request.headers.get(EXECUTION_GENERATION_HEADER) ?? undefined;
      if (route === WIRE_ROUTES.artifact) {
        const response = await loadArtifact(request, parsed.value, store, bridge);
        if (response.ok) calls.push({ route, generation });
        return response;
      }
      const address = requestAddress.safeParse(parsed.value);
      if (!address.success) return new Response("invalid address", { status: 400 });
      const { continuationKey, dispatchId } = address.data;
      const allowed = await bridge.guard(request, continuationKey, dispatchId);
      if (Result.isError(allowed)) return new Response("denied", { status: allowed.error.status });
      calls.push({ route, generation });
      if (route === WIRE_ROUTES.streamToken)
        return Response.json({ token: identity.id + "-token" });
      if (route === WIRE_ROUTES.steer || route === WIRE_ROUTES.cancel)
        return Response.json({ ok: true, status: "accepted" });
      if (route === WIRE_ROUTES.reset) {
        sessions.delete(continuationKey);
        return Response.json({ ok: true, status: "reset" });
      }
      const sessionId = sessions.get(continuationKey)?.id ?? crypto.randomUUID();
      sessions.set(continuationKey, { id: sessionId });
      if (
        route === WIRE_ROUTES.message &&
        !(await acknowledge(store, address.data, generation, sessionId))
      ) {
        return new Response("lost ownership", { status: 409 });
      }
      return Response.json({ ok: true, sessionId, continuationToken: continuationKey });
    },
  });
  return {
    server,
    sessions,
    calls,
    paths,
    failures,
    identity,
    origin: server.url.origin,
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

function fixture() {
  const data = conversationFixture();
  const { redis, store } = data;
  const legacy = deployment(store, {
    id: "legacy",
    projectId: "project-legacy",
    runtime: "eve-0.31.3",
    sandbox: "vercel-sandbox-v1",
  });
  const current = deployment(store, {
    id: "candidate",
    projectId: "project-candidate",
    runtime: "eve-1.30.0",
    sandbox: "vercel-sandbox-v1",
  });
  const parsed = parseExecutionTargets(
    JSON.stringify({
      legacy: legacy.identity.id,
      current: current.identity.id,
      targets: [legacy, current].map(({ identity, origin }) => ({
        identity,
        origin,
        enabled: true,
        capabilities: ["session-affinity-v1"],
      })),
    }),
  );
  if (Result.isError(parsed)) return panic("Invalid target fixture", parsed.error);
  const config = parsed.value;
  const client = (registry = config) =>
    createRoutedAgentClient({ store, config: registry, secret });
  const rollback = () => client({ ...config, current: config.legacy });
  const reporter = { emit: () => undefined, captureDefect: () => undefined };
  const submit = (payload: MessagePayload, stopped = false, eve = client()) =>
    submitMessage({ deps: { eve, store, reporter }, isStopped: () => stopped }, payload);
  return {
    redis,
    store,
    legacy,
    current,
    config,
    client,
    rollback,
    submit,
    async [Symbol.asyncDispose]() {
      await Promise.all([legacy[Symbol.asyncDispose](), current[Symbol.asyncDispose]()]);
      await data[Symbol.asyncDispose]();
    },
  };
}

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

redisTest(
  "deployment bypass secrets stay with their origin and rotate without repinning",
  async () => {
    await using f = fixture();
    const origin = (id: string) => `https://agent-${id}-a12345678-hackers.vercel.app`;
    const protectedClient = (version: string) => {
      const config = parseExecutionTargets(
        JSON.stringify({
          ...f.config,
          targets: f.config.targets.map((target) => ({
            ...target,
            origin: origin(target.identity.id),
            protectionBypass: `test-bypass-${target.identity.id}-${version}`,
          })),
        }),
      );
      if (Result.isError(config)) return panic("Invalid protected deployment", config.error);
      return f.client(config.value);
    };

    // Call the local request handlers directly. No URL reaches DNS, including an unexpected one.
    const requests: Array<[string, string | null]> = [];
    using transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          const url = URL.parse(request.url);
          const local = [f.legacy, f.current].find((d) => origin(d.identity.id) === url?.origin);
          if (!local || !url) return new Response("unrecognized origin", { status: 403 });
          requests.push([url.href, request.headers.get("x-vercel-protection-bypass")]);
          const response = await Result.tryPromise(async () => local.server.fetch(request));
          if (Result.isError(response)) return panic("Local handler failed", response.error);
          return response.value;
        },
        { preconnect: fetch.preconnect },
      ),
    );

    const legacy = message("200000000000000002");
    f.legacy.sessions.set(legacy.continuationKey, { id: "existing" });
    const current = message();
    const first = protectedClient("first");
    const rotated = protectedClient("rotated");
    for (const payload of [legacy, current]) {
      const { continuationKey } = payload;
      expect(Result.isOk(await f.submit(payload, false, first))).toBe(true);
      const active = await f.store.deliveries.holder(continuationKey);
      if (!active) return panic("Missing protected delivery");
      const { dispatchId, sessionId } = active;
      const access = await rotated.streamAccess({ dispatchId, continuationKey });
      if (Result.isError(access)) return panic("Missing protected stream", access.error);
      expect(Result.isOk(await access.value.client.streamToken())).toBe(true);
      expect(Result.isOk(await rotated.fetchArtifact(artifact, dispatchId, continuationKey))).toBe(
        true,
      );
      const stop = await rotated.sendCancel({
        dispatchId,
        continuationKey,
        sessionId,
        principal,
        channelId: payload.channel.id,
        anchorMessageId: payload.messageId,
        interactionId: "100000000000000005",
        eveTurnId: "turn",
        renderRevision: 1,
      });
      expect(stop).toEqual(
        Result.ok({ ok: true, status: payload === current ? "accepted" : "unsupported" }),
      );
      for (const key of [executionKey(continuationKey), dispatchExecutionKey(dispatchId)]) {
        const binding = await f.redis.get(key);
        expect(binding).toMatchObject({ sessionId });
        expect(JSON.stringify(binding)).not.toContain("test-bypass-");
      }
    }
    expect(transport).toHaveBeenCalledTimes(requests.length);
    expect(requests).toEqual([
      [origin("legacy") + EXECUTION_PROBE_ROUTE, "test-bypass-legacy-first"],
      [origin("legacy") + WIRE_ROUTES.message, "test-bypass-legacy-first"],
      [origin("legacy") + WIRE_ROUTES.streamToken, "test-bypass-legacy-rotated"],
      [origin("legacy") + WIRE_ROUTES.artifact, "test-bypass-legacy-rotated"],
      [origin("legacy") + EXECUTION_PROBE_ROUTE, "test-bypass-legacy-first"],
      [origin("candidate") + EXECUTION_PROBE_ROUTE, "test-bypass-candidate-first"],
      [origin("candidate") + WIRE_ROUTES.message, "test-bypass-candidate-first"],
      [origin("candidate") + WIRE_ROUTES.streamToken, "test-bypass-candidate-rotated"],
      [origin("candidate") + WIRE_ROUTES.artifact, "test-bypass-candidate-rotated"],
      [origin("candidate") + WIRE_ROUTES.cancel, "test-bypass-candidate-rotated"],
    ]);
  },
);

redisTest("a fresh conversation without a registry still uses the direct agent", async () => {
  await using data = conversationFixture();
  const { store } = data;
  await using direct = deployment(
    store,
    {
      id: "direct",
      projectId: "direct-project",
      runtime: "eve-1.30.0",
      sandbox: "vercel-sandbox-v1",
    },
    false,
  );
  const client = createRoutedAgentClient({ store, baseUrl: direct.origin, secret });
  const payload = delivery();
  expect(Result.isOk(await client.sendMessage(payload))).toBe(true);
  expect(direct.paths).toEqual([WIRE_ROUTES.message]);
  expect(direct.calls[0]?.generation).toBeUndefined();
  expect(await store.executions.read(payload.continuationKey)).toEqual(Result.ok(undefined));
  expect(await store.executions.dispatch(payload.dispatchId)).toEqual(Result.ok(undefined));
});

redisTest("a legacy artifact requires a matching active dispatch and confirmed owner", async () => {
  await using f = fixture();
  const payload = message();
  const { continuationKey, messageId } = payload;
  const sessionId = "active-legacy-session";
  await f.store.delivery.enqueue(payload);
  const claimed = await f.store.delivery.claim(continuationKey);
  if (Result.isError(claimed) || !claimed.value)
    return panic("Legacy delivery needs an active claim");
  const { dispatchId } = claimed.value.payload;
  const admission = await f.store.delivery.markLive(continuationKey, dispatchId, messageId);
  if (admission.status !== "start") return panic("Legacy ingress must start");
  expect(
    await f.store.delivery.confirmSession(continuationKey, dispatchId, messageId, sessionId),
  ).toBe(true);
  await f.store.delivery.releaseIngress(continuationKey, admission.attempt);
  const fetchChart = () => f.client().fetchArtifact(artifact, dispatchId, continuationKey);
  f.legacy.sessions.set(continuationKey, { id: "different-session" });
  expect(Result.isError(await fetchChart())).toBe(true);
  expect(await f.store.executions.read(continuationKey)).toEqual(Result.ok(undefined));
  expect(await f.store.executions.dispatch(dispatchId)).toEqual(Result.ok(undefined));
  f.legacy.sessions.set(continuationKey, { id: sessionId });
  expect(await fetchChart()).toMatchObject({ status: "ok", value: Buffer.from("chart") });
  const binding = await f.store.executions.read(continuationKey);
  expect(binding).toMatchObject({
    status: "ok",
    value: { sessionId, identity: f.legacy.identity },
  });
  expect(await f.store.executions.dispatch(dispatchId)).toEqual(binding);
  expect(f.current.paths).toHaveLength(0);
  expect(f.legacy.calls.map((call) => call.route)).toEqual([WIRE_ROUTES.artifact]);
});

redisTest(
  "a pre-upgrade session stays on its original deployment across gateway restarts",
  async () => {
    await using f = fixture();
    const payload = delivery();
    f.legacy.sessions.set(payload.continuationKey, { id: "original" });
    expect(await f.client().sendMessage(payload)).toMatchObject({
      status: "ok",
      value: { sessionId: "original" },
    });
    expect(await f.client().sendMessage({ ...delivery(), kind: "followup" })).toMatchObject({
      status: "ok",
      value: { sessionId: "original" },
    });
    expect(f.current.paths).toHaveLength(0);
    expect(f.legacy.paths).toEqual([
      EXECUTION_PROBE_ROUTE,
      WIRE_ROUTES.message,
      WIRE_ROUTES.message,
    ]);
    expect(f.legacy.calls[0]?.generation).toBeDefined();
    expect(f.legacy.calls[0]?.generation).toBe(f.legacy.calls[1]?.generation);
  },
);

redisTest("approval, steer and token renewal stay on the candidate after rollback", async () => {
  await using f = fixture();
  const payload = delivery();
  const { continuationKey, dispatchId } = payload;
  expect(Result.isOk(await f.client().sendMessage(payload))).toBe(true);
  const rollback = f.rollback();
  expect(
    Result.isOk(
      await rollback.sendInteraction({
        continuationKey,
        dispatchId,
        interactionId: "100000000000000004",
        renderRevision: 2,
        requestId: "review",
        authChannelId: payload.channel.id,
        optionId: "approve",
        principal,
      }),
    ),
  ).toBe(true);
  expect(Result.isOk(await rollback.sendSteer({ continuationKey }))).toBe(true);
  const access = await rollback.streamAccess(payload);
  if (Result.isError(access)) return panic("Stream access failed", access.error);
  expect(access.value.runtime).toBe(f.current.identity.runtime);
  expect(await access.value.client.streamToken()).toMatchObject({
    status: "ok",
    value: "candidate-token",
  });
  expect(f.legacy.calls).toHaveLength(0);
  expect(f.current.calls.map((call) => call.route)).toEqual([
    WIRE_ROUTES.message,
    WIRE_ROUTES.interaction,
    WIRE_ROUTES.steer,
    WIRE_ROUTES.streamToken,
  ]);
  expect(new Set(f.current.calls.map((call) => call.generation)).size).toBe(1);
  expect(Result.isOk(await rollback.sendMessage(delivery("200000000000000002")))).toBe(true);
  expect(f.legacy.calls.map((call) => call.route)).toEqual([WIRE_ROUTES.message]);
});

redisTest(
  "forgetting the target or the entire registry cannot redirect bound work to a default URL",
  async () => {
    await using f = fixture();
    const payload = delivery();
    expect(Result.isOk(await f.client().sendMessage(payload))).toBe(true);
    const missing = f.client({
      ...f.config,
      current: f.config.legacy,
      targets: f.config.targets.filter((target) => target.identity.id === f.config.legacy),
    });
    const direct = createRoutedAgentClient({ store: f.store, baseUrl: f.legacy.origin, secret });
    for (const orphan of [missing, direct]) {
      expect(Result.isError(await orphan.sendMessage(payload))).toBe(true);
      expect(Result.isError(await orphan.streamAccess(payload))).toBe(true);
      expect(
        Result.isError(
          await orphan.fetchArtifact(artifact, payload.dispatchId, payload.continuationKey),
        ),
      ).toBe(true);
    }
    expect(f.current.paths).toEqual([EXECUTION_PROBE_ROUTE, WIRE_ROUTES.message]);
    expect(f.legacy.paths).toEqual([EXECUTION_PROBE_ROUTE]);
  },
);

redisTest("failed, redirected or malformed ownership probes never bind new work", async () => {
  await using f = fixture();
  const payload = message();
  f.legacy.failures.push(
    new Response("", { status: 404 }),
    new Response("", { status: 503 }),
    Response.redirect(f.current.origin + EXECUTION_PROBE_ROUTE, 307),
    new Response("malformed"),
    Response.json({ ok: true, protocol: "session-affinity-v1", identity: f.current.identity }),
    Response.json({
      ok: true,
      protocol: "session-affinity-v1",
      identity: { ...f.legacy.identity, projectId: "repointed" },
    }),
  );
  const count = f.legacy.failures.length;
  for (let attempt = 0; attempt < count; attempt++) {
    expect(Result.isError(await f.submit(payload))).toBe(true);
    expect(await f.store.executions.read(payload.continuationKey)).toEqual(Result.ok(undefined));
    expect(await f.store.deliveries.queueDepth(payload.continuationKey)).toBe(0);
  }
  expect(f.current.paths).toHaveLength(0);
  expect(f.legacy.calls).toHaveLength(0);
});

redisTest(
  "a queued delivery keeps the deployment selected before admission even after restart",
  async () => {
    await using f = fixture();
    const payload = message();
    expect(Result.isOk(await f.submit(payload, true))).toBe(true);
    expect(f.current.calls).toHaveLength(0);
    const claimed = await f.store.delivery.claim(payload.continuationKey);
    if (Result.isError(claimed) || !claimed.value)
      return panic("Queue did not retain the accepted delivery");
    expect(Result.isOk(await f.rollback().sendMessage(claimed.value.payload))).toBe(true);
    expect(f.current.calls.map((call) => call.route)).toEqual([WIRE_ROUTES.message]);
    expect(f.legacy.calls).toHaveLength(0);
  },
);

redisTest("work predating the registry stays on legacy even without a session", async () => {
  await using f = fixture();
  const payload = message();
  await f.store.delivery.enqueue({ ...payload, messageId: "100000000000000009" });
  expect(Result.isOk(await f.submit(payload))).toBe(true);
  expect(f.legacy.calls.map((call) => call.route)).toEqual([WIRE_ROUTES.message]);
  expect(f.current.calls).toHaveLength(0);
  expect(await f.store.deliveries.queueDepth(payload.continuationKey)).toBe(1);
});

redisTest("an unreadable active delivery cannot be classified as idle", async () => {
  await using f = fixture();
  const payload = delivery();
  await f.redis.set("agent:active:" + payload.continuationKey, "invalid JSON");
  expect(Result.isError(await f.client().sendMessage(payload))).toBe(true);
  expect(await f.store.executions.read(payload.continuationKey)).toEqual(Result.ok(undefined));
  expect(f.current.calls).toHaveLength(0);
  expect(f.legacy.calls).toHaveLength(0);
});

redisTest(
  "reset rejects stale writes but a pending artifact still uses its original dispatch pin",
  async () => {
    await using f = fixture();
    const payload = message();
    expect(Result.isOk(await f.submit(payload))).toBe(true);
    const { continuationKey } = payload;
    const active = await f.store.deliveries.read(continuationKey);
    if (!active) return panic("Submitted dispatch must have a delivery record");
    const { dispatchId } = active;
    const resetId = await f.store.delivery.beginReset(continuationKey);
    const client = f.rollback();
    expect(
      Result.isOk(
        await client.sendReset({ continuationKey, resetId, reason: "Start over", principal }),
      ),
    ).toBe(true);
    expect(await f.store.delivery.commitReset(continuationKey, resetId)).toBe(true);
    expect(Result.isError(await client.streamAccess({ dispatchId, continuationKey }))).toBe(true);
    expect(Result.isError(await client.sendMessage({ ...payload, dispatchId }))).toBe(true);
    expect(Result.isOk(await client.sendMessage(delivery()))).toBe(true);
    const receipt = await client.fetchArtifact(artifact, dispatchId, continuationKey);
    expect(receipt).toMatchObject({ status: "ok", value: Buffer.from("chart") });
    expect(f.legacy.calls).toHaveLength(0);
    expect(f.current.calls.map((call) => call.route)).toEqual([
      WIRE_ROUTES.message,
      WIRE_ROUTES.reset,
      WIRE_ROUTES.message,
      WIRE_ROUTES.artifact,
    ]);
    const first = f.current.calls[0]?.generation;
    expect(first).toBeDefined();
    expect(f.current.calls[1]?.generation).toBe(first);
    expect(f.current.calls[2]?.generation).not.toBe(first);
    expect(f.current.calls[3]?.generation).toBe(first);
  },
);
