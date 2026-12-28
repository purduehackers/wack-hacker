import { expect, spyOn, test } from "bun:test";

import { WIRE_ROUTES, type DeliveryPayload } from "@repo/shared/wire";
import { Result } from "better-result";

import { createAgentClient, type AgentClient } from "./client.ts";

const principal = {
  userId: "100000000000000001",
  username: "requester",
  nickname: "Requester",
  memberRoles: [],
};
const continuationKey = "100000000000000002";
const delivery: DeliveryPayload = {
  kind: "mention",
  dispatchId: "11e101e0-36a7-4d5b-a194-9745530ca24a",
  continuationKey,
  messageId: "100000000000000003",
  channel: { id: continuationKey, name: "test" },
  principal,
  content: "Do the work",
};

async function recordRequests(
  reply: (attempt: number) => Response,
  exercise: (client: AgentClient) => Promise<void>,
) {
  const attempts: { path: string; body: string }[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      attempts.push({ path: URL.parse(request.url)?.pathname ?? "", body: await request.text() });
      return reply(attempts.length);
    },
  });
  await exercise(createAgentClient({ baseUrl: server.url.href, secret: "test", continuationKey }));
  return attempts;
}

function temporaryFailure() {
  return new Response("temporary failure", { status: 503 });
}

test("direct and local clients never send an automation bypass", async () => {
  using request = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ token: "direct" }))
    .mockResolvedValue(Response.json({ token: "local" }));
  for (const endpoint of [
    { baseUrl: "https://wack-123456abc-purdue-hackers.vercel.app" },
    { baseUrl: "http://127.0.0.1:3000", protectionBypass: "unused-test-token" },
  ]) {
    const client = createAgentClient({ ...endpoint, secret: "test", continuationKey });
    expect(Result.isOk(await client.streamToken())).toBe(true);
  }
  expect(request).toHaveBeenCalledTimes(2);
  for (const [, init] of request.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test");
    expect(headers.has("x-vercel-protection-bypass")).toBe(false);
  }
});

test("an upstream rejection cannot echo the protection bypass into logged errors", async () => {
  const protectionBypass = "test-protection-secret";
  const client = createAgentClient({
    baseUrl: "https://wack-123456abc-purdue-hackers.vercel.app",
    secret: "ingress",
    continuationKey,
    protectionBypass,
  });
  using request = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("x".repeat(504) + protectionBypass, { status: 401 }))
    .mockResolvedValue(Response.json({ ok: false, tag: "denied", message: protectionBypass }));
  for (const attempt of [await client.probe(), await client.sendMessage(delivery)]) {
    expect(attempt).toMatchObject({
      status: "error",
      error: { detail: "Agent response contained a credential" },
    });
    expect(JSON.stringify(attempt)).not.toContain("test-pro");
  }
  expect(request).toHaveBeenCalledTimes(2);
});

test("new messages and steering get one attempt even when admission is uncertain", async () => {
  const steer = { continuationKey };
  const requests = await recordRequests(temporaryFailure, async (client) => {
    expect(Result.isError(await client.sendMessage(delivery))).toBe(true);
    expect(Result.isError(await client.sendSteer(steer))).toBe(true);
  });
  expect(requests).toEqual([
    { path: WIRE_ROUTES.message, body: JSON.stringify(delivery) },
    { path: WIRE_ROUTES.steer, body: JSON.stringify(steer) },
  ]);
});

test("reset and interaction retry once with the same request bytes", async () => {
  const reset = {
    continuationKey,
    resetId: "12e101e0-36a7-4d5b-a194-9745530ca24a",
    reason: "Requested reset",
    principal,
  };
  const interaction = {
    continuationKey,
    dispatchId: delivery.dispatchId,
    interactionId: "100000000000000006",
    renderRevision: 1,
    requestId: "request",
    authChannelId: delivery.channel.id,
    optionId: "approve",
    principal,
  };
  const requests = await recordRequests(temporaryFailure, async (client) => {
    expect(Result.isError(await client.sendReset(reset))).toBe(true);
    expect(Result.isError(await client.sendInteraction(interaction))).toBe(true);
  });
  const resetRequest = { path: WIRE_ROUTES.reset, body: JSON.stringify(reset) };
  const answer = { path: WIRE_ROUTES.interaction, body: JSON.stringify(interaction) };
  expect(requests).toEqual([resetRequest, resetRequest, answer, answer]);
});

test("stream token retrieval recovers after a transient failure", async () => {
  const requests = await recordRequests(
    (attempt) => (attempt === 1 ? temporaryFailure() : Response.json({ token: "new-token" })),
    async (client) => {
      expect(await client.streamToken()).toMatchObject({ status: "ok", value: "new-token" });
    },
  );
  const token = { path: WIRE_ROUTES.streamToken, body: JSON.stringify({ continuationKey }) };
  expect(requests).toEqual([token, token]);
});

test("an exact task cancellation retries only the original receipt and turn", async () => {
  const cancel = {
    continuationKey,
    dispatchId: delivery.dispatchId,
    sessionId: "session-123",
    eveTurnId: "turn-123",
    renderRevision: 1,
    anchorMessageId: "100000000000000005",
    channelId: delivery.channel.id,
    interactionId: "100000000000000006",
    principal,
  };
  const sent = await recordRequests(
    (attempt) =>
      attempt === 1 ? temporaryFailure() : Response.json({ ok: true, status: "accepted" }),
    async (client) => {
      expect(await client.sendCancel(cancel)).toEqual(Result.ok({ ok: true, status: "accepted" }));
    },
  );
  const request = { path: WIRE_ROUTES.cancel, body: JSON.stringify(cancel) };
  expect(sent).toEqual([request, request]);
});

test("the ingress bearer never follows a redirect from a deployment", async () => {
  let redirected = false;
  using other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      redirected = true;
      return Response.json({
        ok: true,
        sessionId: "redirected",
        continuationToken: continuationKey,
      });
    },
  });
  await recordRequests(
    () => Response.redirect(other.url.href, 307),
    async (client) => {
      expect(Result.isError(await client.sendMessage(delivery))).toBe(true);
    },
  );
  expect(redirected).toBe(false);
});

test("a permanent rejection gets one attempt even on a retryable route", async () => {
  const requests = await recordRequests(
    () => new Response("forbidden", { status: 403 }),
    async (client) => {
      expect(Result.isError(await client.streamToken())).toBe(true);
    },
  );
  expect(requests).toHaveLength(1);
});

test("artifact downloads check the byte count and return typed failures", async () => {
  const artifact = {
    id: "a".repeat(32),
    filename: "output.txt",
    mediaType: "text/plain",
    bytes: 5,
    sha256: "b".repeat(64),
  };
  const requests = await recordRequests(
    (attempt) => new Response(attempt === 1 ? "hello" : "hi"),
    async (client) => {
      const download = await client.fetchArtifact(artifact, delivery.dispatchId);
      expect(download).toMatchObject({ status: "ok", value: Buffer.from("hello") });
      const truncated = await client.fetchArtifact(artifact, delivery.dispatchId);
      expect(truncated).toMatchObject({
        status: "error",
        error: { _tag: "UpstreamError", status: 502 },
      });
    },
  );
  const requestBody = JSON.stringify({ id: artifact.id, dispatchId: delivery.dispatchId });
  const download = { path: WIRE_ROUTES.artifact, body: requestBody };
  expect(requests).toEqual([download, download]);
});
