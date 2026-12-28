import { expect, mock, test } from "bun:test";

import type { ExecutionBinding } from "@repo/shared/conversations";
import { Transient } from "@repo/shared/errors";
import {
  EXACT_TURN_RUNTIME,
  type CancelRequestPayload,
  type CancelResponse,
} from "@repo/shared/wire";
import { Result } from "better-result";

import type { ExecutionTarget } from "./execution-targets.ts";
import { createRoutedCancellation } from "./routed-cancellation.ts";

const command: CancelRequestPayload = {
  continuationKey: "100000000000000001",
  channelId: "100000000000000001",
  dispatchId: "a4dbbe19-9efd-4870-a997-3314ffa42088",
  sessionId: "original-session",
  eveTurnId: "original-turn",
  anchorMessageId: "100000000000000002",
  interactionId: "100000000000000003",
  renderRevision: 17,
  principal: {
    userId: "100000000000000004",
    username: "member",
    nickname: "Member",
    memberRoles: [],
  },
};

const identity = {
  id: "deployment",
  projectId: "project",
  runtime: EXACT_TURN_RUNTIME,
  sandbox: "vercel-sandbox-v1",
} satisfies ExecutionTarget["identity"];

const binding: ExecutionBinding = {
  identity,
  originHash: "f".repeat(64),
  generation: "5556ed4b-d68c-43a1-a64d-8a100625cb09",
  sessionId: command.sessionId,
  version: 1,
};

const target: ExecutionTarget = {
  identity,
  enabled: true,
  origin: "http://127.0.0.1:4401",
  capabilities: ["session-affinity-v1"],
};

function route(destination = target, owner = binding) {
  const sendCancel = mock(async (_payload: CancelRequestPayload) =>
    Result.ok({ ok: true, status: "accepted" } satisfies CancelResponse),
  );
  const resolve = mock(async () =>
    Result.ok({
      client: { sendCancel },
      binding: owner,
      target: destination,
    }),
  );
  return { resolve, sendCancel, agent: createRoutedCancellation({ resolve }) };
}

test("a verified session owner supports Stop without a separate operator flag", async () => {
  const { agent, sendCancel, resolve } = route();
  expect(await agent.supportsCancel({ continuationKey: command.continuationKey })).toBe(false);
  expect(resolve).not.toHaveBeenCalled();
  expect(await agent.supportsCancel(command)).toBe(true);
  expect(await agent.sendCancel(command)).toEqual(Result.ok({ ok: true, status: "accepted" }));
  expect(sendCancel.mock.calls).toEqual([[command]]);
});

test("a legacy, future, missing, or disabled runtime cannot advertise or receive Stop", async () => {
  const routes = [
    route({ ...target, enabled: false }),
    route({ ...target, capabilities: [] }),
    route({ ...target, identity: { ...identity, runtime: "eve-0.31.3" } }),
    route({ ...target, identity: { ...identity, runtime: "eve-9.9.9" } }),
    route(target, { ...binding, sessionId: undefined }),
    route(target, { ...binding, identity: { ...identity, runtime: "eve-0.81.1" } }),
  ];
  for (const { agent, sendCancel } of routes) {
    expect(await agent.supportsCancel(command)).toBe(false);
    expect(await agent.sendCancel(command)).toEqual(Result.ok({ ok: true, status: "unsupported" }));
    expect(sendCancel).not.toHaveBeenCalled();
  }
});

test("a changed session must not inherit Stop even on the same deployment", async () => {
  const { agent, sendCancel } = route(target, { ...binding, sessionId: "replacement" });
  expect(await agent.supportsCancel(command)).toBe(false);
  expect(await agent.sendCancel(command)).toEqual(Result.ok({ ok: true, status: "stale" }));
  expect(sendCancel).not.toHaveBeenCalled();
});

test("a temporary lookup error hides Stop without establishing a new route", async () => {
  const failure = new Transient({ operation: "read pin", detail: "Redis unavailable" });
  const agent = createRoutedCancellation({ resolve: async () => Result.err(failure) });
  expect(await agent.supportsCancel(command)).toBe(false);
  expect(await agent.sendCancel(command)).toEqual(Result.err(failure));
});
