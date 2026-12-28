import { expect, test } from "bun:test";

import { wireNull } from "@repo/shared/json";
import type { RedisClient } from "@repo/shared/redis";
import { emptySessionView, foldEvents, type Fact } from "eve/events";
import type { HookEventMap } from "eve/hooks";

import { recordUsageTelemetry } from "../../agent/lib/telemetry.ts";

const ctx = {
  session: { id: "root" },
  position: { line: 3, index: 2 },
  view: emptySessionView(),
};

const usage = { inputTokens: 7, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 };
const event: HookEventMap["usage.recorded"] = {
  type: "usage.recorded",
  scope: { turnId: "turn" },
  data: { kind: "model", usage, owner: { runId: "run" } },
};

function counter() {
  const calls: Parameters<RedisClient["eval"]>[] = [];
  const redis: Pick<RedisClient, "eval"> = {
    async eval(...args) {
      calls.push(args);
      return [11, 1];
    },
  };
  return { calls, redis };
}

test("turn counters exclude cache tokens and use a stable id per fact, including retries", async () => {
  const { calls, redis } = counter();
  await recordUsageTelemetry(event, ctx, redis);
  await recordUsageTelemetry(event, ctx, redis);
  await recordUsageTelemetry(event, { ...ctx, position: { line: 3, index: 3 } }, redis);
  expect(calls[0]?.[1]).toEqual([
    "agent:turn-tokens:root:turn",
    "agent:turn-tokens:root:turn:events",
  ]);
  expect(calls.map((entry) => entry[2])).toEqual([
    [11, 86_400, "root:3:2"],
    [11, 86_400, "root:3:2"],
    [11, 86_400, "root:3:3"],
  ]);
});

test("a delegated run counts on the parent once, when Eve reports its call usage", async () => {
  const { calls, redis } = counter();
  const parent = {
    sessionId: "root",
    rootSessionId: "root",
    turn: { id: "turn", sequence: 0 },
    callId: "delegation",
  };
  await recordUsageTelemetry(event, { ...ctx, session: { id: "child", parent } }, redis);
  const delegated = { ...event.data, owner: { callId: parent.callId } };
  await recordUsageTelemetry({ ...event, data: delegated }, ctx, redis);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[1][0]).toBe("agent:turn-tokens:root:turn");
});

test("usage outside a turn and cache-only usage leave the footer counter alone", async () => {
  const { calls, redis } = counter();
  await recordUsageTelemetry({ type: "usage.recorded", data: event.data }, ctx, redis);
  const cacheOnly = { ...usage, inputTokens: 0, outputTokens: 0 };
  await recordUsageTelemetry({ ...event, data: { ...event.data, usage: cacheOnly } }, ctx, redis);
  expect(calls).toHaveLength(0);
});

test("usage can inherit the original turn from its run or delegated call", async () => {
  const { calls, redis } = counter();
  const facts: Fact[] = [
    {
      type: "turn.started",
      data: { turnId: "original", cause: { deliveryId: "message" }, follows: wireNull },
    },
    { type: "model.requested", data: { runId: "run", owner: { turnId: "original" } } },
    {
      type: "call.requested",
      data: {
        callId: "task",
        owner: { runId: "run" },
        capability: { kind: "agent", name: "docs" },
      },
    },
  ];
  const view = foldEvents(
    ctx.view,
    facts.map((entry, line) => ({
      ...entry,
      meta: { at: "2026-12-01T00:00:00.000Z", position: { line, index: 0 }, endOfLine: true },
    })),
  );
  await recordUsageTelemetry({ type: "usage.recorded", data: event.data }, { ...ctx, view }, redis);
  await recordUsageTelemetry(
    { type: "usage.recorded", data: { ...event.data, owner: { callId: "task" } } },
    { ...ctx, view, position: { line: 4, index: 0 } },
    redis,
  );
  expect(calls.map((entry) => entry[1][0])).toEqual([
    "agent:turn-tokens:root:original",
    "agent:turn-tokens:root:original",
  ]);
});
