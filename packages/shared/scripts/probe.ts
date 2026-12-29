/** @fileoverview Run Redis probes on synthetic conversations and remove their records on exit. */

import { panic } from "better-result";
import { z } from "zod";

import {
  activeKey,
  AGENT_READY_SET_KEY,
  AGENT_RENDER_READY_SET_KEY,
  AGENT_RENDER_WATCH_KEY,
  parkedKey,
  pendingKey,
  QUEUE_INDEX_KEY,
  queueMember,
  renderClaimKey,
  renderIntentKey,
  renderMember,
  renderOutcomeKey,
  renderProjectionKey,
  renderRepaintKey,
  renderTargetKey,
  renderWatchKey,
  renderWritesKey,
  resetKey,
  resetPendingKey,
  seenKey,
} from "../src/conversations/keys.ts";
import { redisEnv } from "../src/env/scripts.ts";
import { stored } from "../src/json.ts";
import { closeRedis, getRedis, type RedisClient } from "../src/redis/client.ts";
import type { MessagePayload } from "../src/wire.ts";

/** Outside the range Discord mints, so a probe can never collide with real traffic. */
interface ProbeIds {
  readonly continuationKey: string;
  readonly messageId: string;
  readonly userId: string;
}

/** Use the synthetic conversation key as the channel ID in every probe message. */
export function probeMessage(ids: ProbeIds, content: string): MessagePayload {
  return {
    kind: "mention",
    continuationKey: ids.continuationKey,
    content,
    messageId: ids.messageId,
    principal: { userId: ids.userId, username: "probe", nickname: "probe", memberRoles: [] },
    channel: { id: ids.continuationKey, name: "probe" },
  };
}

/** Enqueue creates a render target even when the probe stops before claim. */
async function scrubProbe(
  redis: RedisClient,
  continuationKey: string,
  minted: Set<string>,
): Promise<void> {
  const queues = await redis.eval(
    'return {redis.call("LRANGE", KEYS[1], 0, -1), redis.call("LRANGE", KEYS[2], 0, -1)}',
    [pendingKey(continuationKey), resetPendingKey(continuationKey)],
    [],
  );
  const delivery = stored(
    z.object({ continuationKey: z.literal(continuationKey), dispatchId: z.uuid() }),
  );
  const pending = z.array(z.array(delivery)).safeParse(queues);
  if (!pending.success) panic("unexpected data in probe queues", pending.error);
  for (const entry of pending.data.flat()) {
    minted.add(entry.dispatchId);
  }
  await redis.del(
    activeKey(continuationKey),
    parkedKey(continuationKey),
    pendingKey(continuationKey),
    seenKey(continuationKey),
    resetKey(continuationKey),
    resetPendingKey(continuationKey),
  );
  for (const dispatchId of minted) {
    await redis.del(
      renderTargetKey(dispatchId),
      renderIntentKey(dispatchId),
      renderProjectionKey(dispatchId),
      renderRepaintKey(dispatchId),
      renderWritesKey(dispatchId),
      renderWatchKey(dispatchId),
      renderClaimKey(dispatchId),
      renderOutcomeKey(dispatchId),
    );
    await redis.srem(AGENT_RENDER_READY_SET_KEY, renderMember(dispatchId));
    await redis.eval(
      'return redis.call("ZREM", KEYS[1], ARGV[1])',
      [AGENT_RENDER_WATCH_KEY],
      [renderMember(dispatchId)],
    );
  }
  minted.clear();
  await redis.srem(QUEUE_INDEX_KEY, queueMember(continuationKey));
  await redis.srem(AGENT_READY_SET_KEY, queueMember(continuationKey));
}

/** Set the exit status without interrupting Redis cleanup. */
export function finish(failures: number, success: string): void {
  if (failures === 0) {
    console.info(`\n${success}`);
    return;
  }
  console.error(`\n${failures} failure(s)`);
  process.exitCode = 1;
}

interface Probe extends AsyncDisposable {
  readonly redis: RedisClient;
  readonly minted: Set<string>;
  readonly scrub: () => Promise<void>;
  /** Compared structurally, so an object or array reads as well as a scalar. */
  check: (label: string, actual: unknown, expected: unknown) => void;
  report: (success: string) => void;
}

/** Use `await using` so even failed assertions release the probe's keys and socket. */
export function createProbe(continuationKey: string): Probe {
  const redis = getRedis(redisEnv());
  const minted = new Set<string>();
  const scrub = () => scrubProbe(redis, continuationKey, minted);
  let failures = 0;
  return {
    redis,
    minted,
    scrub,
    [Symbol.asyncDispose]: () => scrub().finally(closeRedis),
    check(label, actual, expected) {
      const ok = JSON.stringify(actual) === JSON.stringify(expected);
      if (!ok) failures += 1;
      console.info(`   ${ok ? "ok  " : "FAIL"} ${label.padEnd(48)} ${JSON.stringify(actual)}`);
      if (!ok) console.error(`        expected ${JSON.stringify(expected)}`);
    },
    report: (success) => finish(failures, success),
  };
}
