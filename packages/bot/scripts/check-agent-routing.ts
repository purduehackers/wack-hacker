/**
 * @fileoverview Check the real gateway against compiled Eve servers on loopback.
 * Add --with-legacy and LEGACY_AGENT_OUTPUT to rehearse promotion and rollback.
 * Empty Workflow directories let us steer and reset without starting a model turn.
 */
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createConversationStore,
  EXECUTION_GENERATION_HEADER,
  type ConversationStore,
} from "@repo/shared/conversations";
import { messageOf } from "@repo/shared/errors";
import { closeRedis, getRedis } from "@repo/shared/redis";
import { WIRE_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";
import { z } from "zod";

import { parseExecutionTargets } from "../src/agent/execution-targets.ts";
import {
  createRoutedAgentClient,
  type ConversationAgentClient,
} from "../src/agent/routed-client.ts";
import { localAgent, startAgent, type LocalAgent } from "./local-agent.ts";

const secret = crypto.randomUUID();
const redisUrl = z.url({ protocol: /^redis$/u, hostname: /^127\.0\.0\.1$/u });
const principal = {
  userId: "100000000000000003",
  username: "routing-check",
  nickname: "Routing check",
  memberRoles: [],
};

function channel() {
  return {
    continuationKey: "99" + Bun.hash(crypto.randomUUID()).toString().padStart(18, "0").slice(-18),
    dispatchId: crypto.randomUUID(),
  };
}

function checked<T>(result: Result<T, Error>, operation: string) {
  assert.ok(
    Result.isOk(result),
    Result.isError(result) ? operation + ": " + result.error.message : operation,
  );
  return result.value;
}

function gateway(store: ConversationStore, registry: string) {
  const config = checked(parseExecutionTargets(registry), "parse registry");
  return createRoutedAgentClient({ store, secret, config });
}

async function verifyOwner(
  store: ConversationStore,
  client: ConversationAgentClient,
  task: ReturnType<typeof channel>,
  agent: LocalAgent,
) {
  const { continuationKey, dispatchId } = task;
  checked(await client.prepareContinuation(task), "prepare " + agent.target.identity.id);
  const owner = checked(await store.executions.read(continuationKey), "read owner");
  assert.ok(owner);
  assert.deepEqual(owner.identity, agent.target.identity);
  assert.deepEqual(checked(await store.executions.dispatch(dispatchId), "read dispatch"), owner);
  checked(await client.sendSteer({ continuationKey }, dispatchId), "steer " + owner.identity.id);
  return owner.generation;
}

async function rejectGeneration(origin: string, continuationKey: string, generation: string) {
  for (const route of [WIRE_ROUTES.steer, WIRE_ROUTES.streamToken]) {
    const response = await Result.tryPromise(() =>
      fetch(origin + route, {
        method: "POST",
        body: JSON.stringify({ continuationKey }),
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + secret,
          [EXECUTION_GENERATION_HEADER]: generation,
        },
      }),
    );
    assert.equal(
      checked(response, "stale request").status,
      409,
      "misrouted generation at " + origin + route,
    );
  }
}

/** A real reset must retire the original generation, even on a retained server. */
async function verifyReset(
  store: ConversationStore,
  client: ConversationAgentClient,
  task: ReturnType<typeof channel>,
  agent: LocalAgent,
) {
  const { continuationKey } = task;
  const generation = await verifyOwner(store, client, task, agent);
  const resetId = await store.delivery.beginReset(continuationKey);
  checked(
    await client.sendReset({ continuationKey, resetId, reason: "Start over", principal }),
    "reset",
  );
  assert.ok(await store.delivery.commitReset(continuationKey, resetId));
  assert.ok(Result.isError(await client.prepareContinuation(task)), "stale dispatch must fail");
  await rejectGeneration(agent.target.origin, continuationKey, generation);
  checked(await client.sendSteer({ continuationKey }), "steer after reset");
  const next = checked(await store.executions.read(continuationKey), "read reset owner");
  assert.deepEqual(next?.identity, agent.target.identity);
  assert.equal(next?.generation, resetId);
}

async function exercise(redis: string, current: LocalAgent, legacy?: LocalAgent) {
  const original = legacy ?? current;
  const targets = legacy ? [legacy.target, current.target] : [current.target];
  function registry(agent: LocalAgent) {
    return JSON.stringify({
      legacy: original.target.identity.id,
      current: agent.target.identity.id,
      targets,
    });
  }
  const env = { secret, registry: registry(current), redisUrl: redis };
  const before = channel();
  const promoted = channel();
  const rollback = channel();
  async function run<T>(check: (store: ConversationStore) => Promise<T>) {
    await using candidate = startAgent(current, env);
    await using retained = legacy && startAgent(legacy, env);
    await Promise.all([candidate.check(), retained?.check()]);
    return await check(createConversationStore({ redis: getRedis({ url: redis }) }));
  }
  try {
    const pinned = await run(async (store) => {
      const first = gateway(store, registry(original));
      const previous = await verifyOwner(store, first, before, original);
      const live = gateway(store, registry(current));
      assert.equal(await verifyOwner(store, live, before, original), previous);
      const generation = await verifyOwner(store, live, promoted, current);
      const direct = createRoutedAgentClient({ store, secret, baseUrl: current.target.origin });
      assert.ok(
        Result.isError(await direct.prepareContinuation(promoted)),
        "a lost registry must fail closed",
      );
      if (legacy) {
        await rejectGeneration(current.target.origin, before.continuationKey, previous);
        await rejectGeneration(legacy.target.origin, promoted.continuationKey, generation);
      }
      return { generation, previous };
    });
    await closeRedis();
    await run(async (store) => {
      const restarted = gateway(store, registry(current));
      assert.equal(await verifyOwner(store, restarted, promoted, current), pinned.generation);
      assert.equal(await verifyOwner(store, restarted, before, original), pinned.previous);
      const reverted = gateway(store, registry(original));
      await verifyOwner(store, reverted, rollback, original);
      await verifyReset(store, reverted, promoted, current);
      if (legacy) await verifyReset(store, reverted, before, legacy);
    });
  } finally {
    const db = getRedis({ url: redis });
    for (const task of [before, promoted, rollback]) {
      await db.del(
        "agent:execution:" + task.continuationKey,
        "agent:dispatch-execution:" + task.dispatchId,
        "agent:reset:" + task.continuationKey,
      );
    }
  }
}

const outcome = await Result.tryPromise(async () => {
  const url = redisUrl.safeParse(process.env["REDIS_TEST_URL"]);
  assert.ok(url.success, "Set REDIS_TEST_URL to a disposable Redis on 127.0.0.1");
  await using dir = await mkdtempDisposable(join(tmpdir(), "wack-routing-"));
  let legacy: LocalAgent | undefined;
  if (process.argv.includes("--with-legacy")) {
    const output = process.env["LEGACY_AGENT_OUTPUT"];
    assert.ok(output, "Set LEGACY_AGENT_OUTPUT to the patched Eve 0.31.3 .output directory");
    legacy = await localAgent(dir.path, output, {
      id: "dpl_legacy",
      projectId: "prj_legacy",
      sandbox: "vercel-sandbox-v1",
      runtime: "eve-0.31.3",
    });
  }
  const current = await localAgent(dir.path, join(import.meta.dir, "../../agents/.output"), {
    id: "dpl_current",
    projectId: "prj_current",
    sandbox: "durable-bash-v2",
    runtime: "eve-1.29.0",
  });
  try {
    await exercise(url.data, current, legacy);
  } finally {
    await closeRedis();
  }
  return legacy ? "promotion, restart and rollback" : "restart and reset";
});
if (Result.isError(outcome)) {
  console.error("Compiled Discord route check failed", messageOf(outcome.error.cause));
  process.exitCode = 1;
} else
  console.info("Compiled Discord routes verified with local Workflow and Redis", outcome.value);
