import { expect, mock, spyOn, test } from "bun:test";

import { Transient, type KnownError } from "@repo/shared/errors";
import { BOT_ROUTES, type ScheduledFirePayload } from "@repo/shared/wire";
import { Result } from "better-result";

import type { ConversationWake } from "../utils/conversation/types.ts";
import { createClient } from "./gateway.ts";
import { handleRequest } from "./server.ts";

const fire: ScheduledFirePayload = {
  scheduleId: "b6424b4b-a602-40d5-b903-4aed7c0dcb05",
  occurrenceId: "d8W0f9UsO4Bi7JIYEXBnOQ",
  ownerId: "123456789012345678",
  channelId: "234567890123456789",
  description: "Meeting reminder",
  actionType: "message",
  prompt: "Meeting starts in an hour.",
  attemptNumber: 1,
  finalAttempt: false,
  scheduledFor: "2026-12-03T12:00:00.000Z",
};

function fixture(outcome: Result<void, KnownError> = Result.ok(undefined)) {
  const wake = mock((_hint?: ConversationWake) => {});
  const admitSchedule = mock(async (_fire: ScheduledFirePayload) => outcome);
  const deps = {
    client: createClient(),
    port: 0,
    conversations: { wake, admitSchedule },
    ingressSecret: "test-secret",
    operationalReady: () => true,
  };
  function request(path: string, init?: RequestInit) {
    return handleRequest(new Request(`http://localhost${path}`, init), deps);
  }
  function post(path: string, body: string, token = deps.ingressSecret) {
    return request(path, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
  }
  return { request, post, wake, admitSchedule };
}

test("health stays unavailable until the gateway connects", async () => {
  const { request } = fixture();
  expect((await request(BOT_ROUTES.health)).status).toBe(503);
});

test("callbacks reject invalid methods, credentials and payloads before admission", async () => {
  const { request, post, wake, admitSchedule } = fixture();
  for (const path of [BOT_ROUTES.parked, BOT_ROUTES.render, BOT_ROUTES.scheduled]) {
    expect((await request(path)).status).toBe(405);
    expect((await post(path, "{", "wrong")).status).toBe(401);
    expect((await post(path, "{")).status).toBe(400);
    expect((await post(path, "{}")).status).toBe(400);
  }
  expect(wake).not.toHaveBeenCalled();
  expect(admitSchedule).not.toHaveBeenCalled();
});

test("render and park wake the right dispatch without scheduling another turn", async () => {
  const { post, wake, admitSchedule } = fixture();
  const dispatchId = crypto.randomUUID();
  const parked = {
    dispatchId,
    continuationKey: fire.channelId,
    messageId: "345678901234567890",
    eveTurnId: "turn",
    sessionId: "session",
  };
  expect((await post(BOT_ROUTES.render, JSON.stringify({ dispatchId }))).status).toBe(202);
  expect((await post(BOT_ROUTES.parked, JSON.stringify(parked))).status).toBe(200);
  expect(wake.mock.calls).toEqual([
    [{ dispatchId }],
    [{ dispatchId, continuationKey: fire.channelId }],
  ]);
  expect(admitSchedule).not.toHaveBeenCalled();
});

test("scheduled callbacks acknowledge an accepted occurrence", async () => {
  const { post, admitSchedule } = fixture();
  expect((await post(BOT_ROUTES.scheduled, JSON.stringify(fire))).status).toBe(202);
  expect(admitSchedule).toHaveBeenCalledWith(fire);
});

test("a typed admission error asks the scheduler to retry without returning its details", async () => {
  using logged = spyOn(console, "error").mockImplementation(() => {});
  const failure = new Transient({ operation: "schedule", detail: "gateway offline" });
  const { post } = fixture(Result.err(failure));
  const response = await post(BOT_ROUTES.scheduled, JSON.stringify(fire));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(failure.detail);
  expect(logged).toHaveBeenCalledWith(expect.any(String), failure);
});
