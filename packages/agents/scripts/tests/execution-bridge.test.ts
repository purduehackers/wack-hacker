import { expect, test } from "bun:test";

import {
  createConversationStore,
  EXECUTION_GENERATION_HEADER,
  type ExecutionBinding,
} from "@repo/shared/conversations";
import { InvalidInput } from "@repo/shared/errors";
import { closeRedis, getRedis } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";

import { createExecutionBridge, legacyIdentity } from "../../agent/lib/discord/execution-bridge.ts";

const identity = {
  id: "dpl_legacy",
  projectId: "prj_legacy",
  runtime: "eve-0.31.3",
  sandbox: "vercel-sandbox-v1",
} as const;
const owner = {
  version: 1,
  generation: crypto.randomUUID(),
  identity,
  originHash: "1".repeat(64),
  sessionId: "session",
} satisfies ExecutionBinding;

const address = "100000000000000001";
const dispatchId = crypto.randomUUID();

function request(generation?: string) {
  const headers = new Headers();
  if (generation !== undefined) headers.set(EXECUTION_GENERATION_HEADER, generation);
  return new Request("https://legacy.example.org/discord/execution", {
    method: "POST",
    headers,
    body: JSON.stringify({ continuationKey: address }),
  });
}

function fixture(conversation: ExecutionBinding, dispatch?: ExecutionBinding) {
  return createExecutionBridge(
    {
      executions: {
        read: async () => Result.ok(conversation),
        dispatch: async () => Result.ok(dispatch),
      },
      deliveries: { readStrict: async () => Result.ok(undefined) },
    },
    identity,
  );
}

test("the hosting platform supplies the deployment identity in production", () => {
  const local = { VERCEL_PROJECT_ID: identity.projectId, AGENT_EXECUTION_ID: "local" };
  expect(legacyIdentity(local)?.id).toBe("local");
  expect(legacyIdentity({ ...local, VERCEL: "1" })).toBeUndefined();
  expect(legacyIdentity({ ...local, VERCEL: "1", VERCEL_DEPLOYMENT_ID: identity.id })).toEqual(
    identity,
  );
});

test("probe replies preserve absence and refuse unreadable delivery ownership", async () => {
  const bridge = fixture(owner);
  const empty = await bridge.probe(request(), async () => undefined);
  expect(await empty.json()).toEqual({ ok: true, identity, protocol: "session-affinity-v1" });
  const active = await bridge.probe(request(), async () => ({ id: "found" }));
  expect(await active.json()).toMatchObject({ sessionId: "found" });
  const unreadable = createExecutionBridge(
    {
      executions: { read: async () => Result.ok(owner), dispatch: async () => Result.ok(owner) },
      deliveries: {
        readStrict: async () =>
          Result.err(new InvalidInput({ subject: "delivery", issues: ["malformed"] })),
      },
    },
    identity,
  );
  expect((await unreadable.probe(request(), async () => undefined)).status).toBe(503);
});

test("only a matching generation and a matching dispatch can start a message", async () => {
  const signed = request(owner.generation);
  const valid = fixture(owner, owner);
  expect(await valid.guard(signed, address, dispatchId)).toEqual(owner);
  for (const incoming of [request(), request(crypto.randomUUID())]) {
    expect(await valid.guard(incoming, address)).toMatchObject({ status: 409 });
  }
  for (const dispatch of [
    undefined,
    { ...owner, generation: crypto.randomUUID() },
    { ...owner, sessionId: "other" },
    { ...owner, originHash: "0".repeat(64) },
    { ...owner, identity: { ...identity, projectId: "prj_wrong" } },
  ]) {
    const denied = await fixture(owner, dispatch).guard(signed, address, dispatchId);
    expect(denied).toMatchObject({ status: 409 });
  }
});

test("an old attachment still uses its own dispatch after an explicit reset", async () => {
  const current = { ...owner, generation: crypto.randomUUID() };
  const bridge = fixture(current, owner);
  expect(await bridge.artifact(request(owner.generation), dispatchId)).toBeUndefined();
  expect(await bridge.artifact(request(current.generation), dispatchId)).toMatchObject({
    status: 409,
  });
  expect(await fixture(current).artifact(request(owner.generation), dispatchId)).toMatchObject({
    status: 409,
  });
});

const redisUrl = process.env["REDIS_TEST_URL"];

test.skipIf(redisUrl === undefined)(
  "legacy confirmation fences delivery and both pins together",
  async () => {
    if (!redisUrl) return;
    const redis = getRedis({ url: redisUrl });
    const store = createConversationStore({ redis });
    const key = "legacy-check-" + crypto.randomUUID();
    const active = "agent:active:" + key;
    const conversation = "agent:execution:" + key;
    const pin = "agent:dispatch-execution:" + dispatchId;
    const lease = { holder: dispatchId, expiresAtMs: Date.now() + 60_000 };
    const delivery = {
      phase: "live",
      dispatchId,
      messageId: "first",
      handoff: lease,
      turn: lease,
      sessionId: "",
      deliveryRaw: "{}",
    };
    const unbound = {
      version: 1,
      generation: owner.generation,
      identity,
      originHash: owner.originHash,
    };
    const confirm = (messageId: string) =>
      store.execution.confirmSession(key, dispatchId, owner.generation, owner.sessionId, messageId);
    try {
      expect(await store.deliveries.readStrict(key)).toEqual(Result.ok(undefined));
      await redis.set(active, "null", { ex: 60 });
      expect(Result.isError(await store.deliveries.readStrict(key))).toBe(true);
      await redis.set(conversation, "null", { ex: 60 });
      expect(Result.isError(await store.executions.read(key))).toBe(true);
      await redis.set(active, delivery, { ex: 60 });
      await redis.set(conversation, unbound, { ex: 60 });
      expect(await confirm("first")).toBe(false);
      await redis.set(pin, { ...unbound, identity: { ...identity, id: "different" } }, { ex: 60 });
      expect(await confirm("first")).toBe(false);
      await redis.set(pin, unbound, { ex: 60 });
      expect(await confirm("other")).toBe(false);
      expect(await redis.get(active)).toEqual(delivery);
      expect(await redis.get(conversation)).toEqual(unbound);
      expect(await redis.get(pin)).toEqual(unbound);
      expect(await confirm("first")).toBe(true);
      expect(await redis.get(active)).toEqual({ ...delivery, sessionId: owner.sessionId });
      expect(await redis.get(conversation)).toEqual(owner);
      expect(await redis.get(pin)).toEqual(owner);
      expect(await redis.pttl(pin)).toBeGreaterThan(0);
      expect(await redis.pttl(active)).toBeGreaterThan(0);
    } finally {
      await redis.del(active, conversation, pin);
      await closeRedis();
    }
  },
);
