/** @fileoverview The Discord ingress bearer alone cannot move a task between Eve deployments. */
import { expect, mock, test } from "bun:test";

import {
  EXECUTION_GENERATION_HEADER,
  type ExecutionBinding,
  type ExecutionIdentity,
} from "@repo/shared/conversations";
import { InvalidInput } from "@repo/shared/errors";
import { EXACT_TURN_RUNTIME } from "@repo/shared/wire";
import { Result } from "better-result";

import {
  createExecutionBridge,
  executionIdentity,
} from "../../agent/lib/discord/execution-bridge.ts";
import manifest from "../../package.json" with { type: "json" };

const continuationKey = "112233445566778899";
const dispatchId = "49facfc3-c85e-40e4-af96-96981ee99561";
const sessionId = "session-a";
const identity: ExecutionIdentity = {
  id: "dpl_new",
  projectId: "prj_new",
  runtime: "eve-1.29.0",
  sandbox: "vercel-sandbox-v1",
};
const binding: ExecutionBinding = {
  version: 1,
  identity,
  originHash: "c".repeat(64),
  generation: "df53ec96-fc3c-439a-bced-cfb91c20e7ad",
  sessionId,
};
const lease = { holder: "gateway", expiresAtMs: 2000 };
const held = {
  dispatchId,
  sessionId,
  messageId: continuationKey,
  phase: "live",
  turn: lease,
  handoff: lease,
  deliveryRaw: "{}",
} as const;

function fixture(current?: ExecutionBinding, pin?: ExecutionBinding, requireRouting = true) {
  const store = {
    deliveries: { readStrict: async () => Result.ok(undefined) },
    executions: { read: async () => Result.ok(current), dispatch: async () => Result.ok(pin) },
  };
  const options = { store, identity: () => identity, requireRouting };
  return { options, ...createExecutionBridge(options) };
}

function request(generation?: string, body = JSON.stringify({ continuationKey })) {
  const headers = new Headers();
  if (generation) headers.set(EXECUTION_GENERATION_HEADER, generation);
  return new Request("https://agent.test/discord/execution", { method: "POST", headers, body });
}

test("production must supply a real deployment ID and project", () => {
  const local = {
    localId: "local",
    hosted: false,
    projectId: identity.projectId,
    deploymentId: undefined,
    sandbox: identity.sandbox,
  };
  expect(executionIdentity(local)).toEqual({ ...identity, id: "local" });
  expect(identity.runtime).toBe(`eve-${manifest.dependencies.eve}`);
  expect(identity.runtime).toBe(EXACT_TURN_RUNTIME);
  expect(executionIdentity({ ...local, hosted: true })).toBeUndefined();
  expect(executionIdentity({ ...local, projectId: undefined })).toBeUndefined();
  expect(executionIdentity({ ...local, hosted: true, deploymentId: identity.id })).toEqual(
    identity,
  );
});

test("a probe checks the address without dispatching or inventing a session", async () => {
  const { probe } = fixture();
  const resolveSession = mock(async () => undefined);
  for (const body of ['{"continuationKey":"bad"}', '{"continuationKey":', "{}"]) {
    expect((await probe(request(undefined, body), resolveSession)).status).toBe(400);
  }
  expect(resolveSession).not.toHaveBeenCalled();
  const absent = await probe(request(), resolveSession);
  expect(await Result.tryPromise(() => absent.json())).toEqual(
    Result.ok({ ok: true, protocol: "session-affinity-v1", identity }),
  );
  expect(resolveSession).toHaveBeenCalledWith(continuationKey);
  const present = await probe(request(), async () => ({ id: sessionId }));
  expect(await Result.tryPromise(() => present.json())).toEqual(
    Result.ok({ ok: true, protocol: "session-affinity-v1", identity, sessionId }),
  );
});

test("a missing, malformed or different recorded owner cannot become a new conversation", async () => {
  const { options } = fixture();
  const probe = createExecutionBridge({
    ...options,
    store: { ...options.store, deliveries: { readStrict: async () => Result.ok(held) } },
  }).probe;
  expect((await probe(request(), async () => undefined)).status).toBe(503);
  expect((await probe(request(), async () => ({ id: "session-b" }))).status).toBe(503);
  expect((await probe(request(), async () => ({ id: sessionId }))).status).toBe(200);
  const malformed = createExecutionBridge({
    ...options,
    store: {
      ...options.store,
      deliveries: {
        readStrict: async () =>
          Result.err(new InvalidInput({ subject: "delivery", issues: ["invalid"] })),
      },
    },
  });
  expect((await malformed.probe(request(), async () => undefined)).status).toBe(503);
});

test("direct access refuses existing pins, generations, and unreadable Redis records", async () => {
  const direct = fixture(undefined, undefined, false);
  expect(await direct.guard(request(), continuationKey, dispatchId)).toEqual(Result.ok(undefined));
  expect(Result.isError(await direct.guard(request(binding.generation), continuationKey))).toBe(
    true,
  );
  for (const bridge of [
    fixture(),
    fixture(binding, undefined, false),
    fixture(undefined, binding, false),
    fixture(binding, binding, false),
  ]) {
    expect(Result.isError(await bridge.guard(request(), continuationKey, dispatchId))).toBe(true);
    expect(Result.isError(await bridge.guardArtifact(request(), dispatchId, continuationKey))).toBe(
      true,
    );
  }
  const malformed = createExecutionBridge({
    ...direct.options,
    store: {
      ...direct.options.store,
      executions: {
        ...direct.options.store.executions,
        read: async () =>
          Result.err(new InvalidInput({ subject: "binding", issues: ["malformed"] })),
      },
    },
  });
  const result = await malformed.guard(request(), continuationKey);
  expect(result).toMatchObject({ status: "error", error: { status: 503 } });
});

test("the server checks every identity field and the request generation", async () => {
  const valid = fixture(binding, binding);
  expect(await valid.guard(request(binding.generation), continuationKey, dispatchId)).toEqual(
    Result.ok(binding),
  );
  expect(Result.isError(await valid.guard(request("old"), continuationKey))).toBe(true);
  for (const foreign of [
    { ...identity, id: "dpl_other" },
    { ...identity, projectId: "prj_other" },
    { ...identity, runtime: "eve-0.31.3" },
    { ...identity, sandbox: "durable-bash-v2" as const },
  ]) {
    const wrong = createExecutionBridge({ ...valid.options, identity: () => foreign });
    expect(Result.isError(await wrong.guard(request(binding.generation), continuationKey))).toBe(
      true,
    );
  }
});

test("a reset fences old commands but preserves the original artifact destination", async () => {
  const next = { ...binding, generation: crypto.randomUUID(), sessionId: "session-b" };
  const bridge = fixture(next, binding);
  const old = request(binding.generation);
  const current = request(next.generation);
  expect(Result.isError(await bridge.guard(old, continuationKey))).toBe(true);
  expect(Result.isError(await bridge.guard(current, continuationKey, dispatchId))).toBe(true);
  expect(Result.isError(await bridge.guardArtifact(current, dispatchId, continuationKey))).toBe(
    true,
  );
  expect(await bridge.guardArtifact(old, dispatchId, continuationKey)).toEqual(Result.ok(binding));
});

test("task controls require the exact session and dispatch", async () => {
  const task = { sessionId, continuationKey, dispatchId };
  const bound = fixture(binding, binding);
  const ingress = request(binding.generation);
  expect(await bound.guardTask(ingress, task)).toEqual(Result.ok(binding));
  expect(Result.isError(await bound.guardTask(ingress, { ...task, sessionId: "other" }))).toBe(
    true,
  );
  const wrong = fixture(binding, { ...binding, originHash: "a".repeat(64) });
  expect(Result.isError(await wrong.guardTask(ingress, task))).toBe(true);
});
