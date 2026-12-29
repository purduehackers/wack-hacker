/** @fileoverview Race real queue and paint leases against simulated Eve and Discord requests. */
import { afterAll, expect, mock, spyOn } from "bun:test";

import type { ConversationStore } from "@repo/shared/conversations";
import { UpstreamError } from "@repo/shared/errors";
import { closeRedis } from "@repo/shared/redis";
import { decodeDeliveryPayload } from "@repo/shared/wire";
import { panic, Result } from "better-result";
import { ComponentType, MessageFlags } from "discord.js";

import {
  AGENT_RENDER_WATCH_KEY,
  pendingKey,
  renderClaimKey,
  renderIntentKey,
  renderMember,
  renderOutcomeKey,
  renderRepaintKey,
  renderProjectionKey,
  renderTargetKey,
  renderWatchKey,
  renderWritesKey,
} from "../../../../shared/src/conversations/keys.ts";
import { LeaseDuration } from "../../../../shared/src/conversations/lease.ts";
import { createConversationStore } from "../../../../shared/src/conversations/store.ts";
import { startTurn } from "../../../../shared/src/conversations/test-delivery.ts";
import { conversationFixture, redisTest } from "../../../../shared/src/conversations/test-redis.ts";
import { fixture } from "../../agent/render/renderer.fixture.ts";
import { submitMessage } from "./queue.ts";
import { applyLatest } from "./render.ts";
import { sweepOnce } from "./sweep.ts";
import type { ConversationFlowDeps } from "./types.ts";

if (process.env["REDIS_TEST_URL"] !== undefined) afterAll(closeRedis);

function unexpected(): never {
  return expect.unreachable("Unexpected external call");
}

function runtime(store: ConversationStore) {
  const discord = fixture();
  const sendSteer = mock(async () => Result.ok(undefined));
  const deps: ConversationFlowDeps = {
    store,
    rest: discord.rest,
    turnMessages: { record: async () => Result.ok(undefined) },
    eve: {
      prepareContinuation: async () => Result.ok(undefined),
      sendCancel: unexpected,
      sendSteer,
      streamAccess: unexpected,
      sendReset: unexpected,
      sendMessage: unexpected,
      sendInteraction: unexpected,
      supportsCancel: async () => false,
      fetchArtifact: unexpected,
    },
    reporter: { emit: () => undefined, captureDefect: unexpected },
    schedules: { admit: unexpected },
  };
  return {
    deps,
    isStopped: () => false,
    sendSteer,
    discord,
    pendingDispatches: new Set<string>(),
    pendingContinuations: new Set<string>(),
  };
}

/** Advance the lease, reservation TTL and any legacy scores by 90 seconds. */
async function advancePastTimeout(f: ReturnType<typeof conversationFixture>, dispatchId: string) {
  await f.redis.del(renderClaimKey(dispatchId));
  await f.redis.eval(
    `local remaining = redis.call("PTTL", KEYS[1])
    if remaining > 0 then redis.call("PEXPIRE", KEYS[1], remaining - 90000) end
    if redis.call("TYPE", KEYS[1]).ok == "zset" then
      for _, token in ipairs(redis.call("ZRANGE", KEYS[1], 0, -1)) do
        redis.call("ZINCRBY", KEYS[1], -90000, token)
      end
    end
    return 1`,
    [renderWritesKey(dispatchId)],
    [],
  );
}

/** Pause Discord after request submission. The old process cannot report success to Redis. */
async function delayedEdit(f: ReturnType<typeof conversationFixture>) {
  const { store, redis } = f;
  const turn = await startTurn(store);
  const { dispatchId, streaming, park, message } = turn;
  const { deps, discord } = runtime(store);
  discord.messages.set(message.anchorMessageId, "working");
  discord.reactions.set(message.anchorMessageId, ["⭐", "👀"]);
  await store.render.publish(streaming);
  const dying = createConversationStore({ redis });
  const checkpoint = dying.render.checkpoint.bind(dying.render);
  dying.render.checkpoint = async (...args) => {
    if (discord.messages.get(message.anchorMessageId) === "preview") {
      return panic("worker crashed before checkpoint");
    }
    return checkpoint(...args);
  };
  dying.render.release = async () => false;
  const submitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const rest = {
    ...discord.rest,
    editMessage: async (channel: string, id: string, content: string) => {
      submitted.resolve();
      await release.promise;
      if (!discord.messages.has(id)) {
        return Result.err(
          new UpstreamError({ service: "discord", status: 404, detail: "deleted" }),
        );
      }
      return discord.rest.editMessage(channel, id, content);
    },
  };
  const worker = applyLatest({ ...deps, store: dying, rest }, dispatchId);
  await submitted.promise;
  await park();
  await advancePastTimeout(f, dispatchId);
  const cold = runtime(createConversationStore({ redis }));
  return {
    ...turn,
    discord,
    cold: { ...cold, deps: { ...cold.deps, rest: discord.rest } },
    land: () => {
      release.resolve();
      return worker;
    },
  };
}

redisTest(
  "after 75 seconds and total Redis cleanup a late preview cannot change the original reply",
  async () => {
    await using f = conversationFixture();
    const { discord, cold, dispatchId, message, land, continuationKey } = await delayedEdit(f);
    const anchor = message.anchorMessageId;
    const link = `https://discord.com/channels/99999999999999709/${continuationKey}/${anchor}`;
    discord.flags.set(anchor, MessageFlags.SuppressEmbeds);
    await sweepOnce(cold);
    expect(await f.store.renders.outcome(dispatchId)).toBe("applied");
    expect(await f.store.deliveries.read(continuationKey)).toBeUndefined();
    expect(discord.messages.get(anchor)).toBe("final");
    expect(discord.flags.get(anchor)).toBe(
      MessageFlags.IsComponentsV2 | MessageFlags.SuppressEmbeds,
    );
    expect(discord.controls.get(anchor)).toEqual([
      { type: ComponentType.TextDisplay, content: "final" },
    ]);
    const saved = (await f.store.renders.projection(dispatchId)).unwrap();
    expect(saved.sealed).toBe(true);
    expect(
      `https://discord.com/channels/99999999999999709/${continuationKey}/${saved.anchorMessageId}`,
    ).toBe(link);
    expect(
      await f.redis.exists(
        AGENT_RENDER_WATCH_KEY,
        renderWatchKey(dispatchId),
        renderWritesKey(dispatchId),
        renderRepaintKey(dispatchId),
      ),
    ).toBe(0);
    for (const key of [renderIntentKey, renderProjectionKey, renderTargetKey, renderOutcomeKey]) {
      expect(await f.redis.pttl(key(dispatchId))).toBeGreaterThan(0);
      await f.redis.del(key(dispatchId));
    }
    discord.reactions.get(anchor)?.push("✅");
    await land();
    expect(discord.invalid).toHaveBeenCalledTimes(1);
    expect(discord.messages.get(anchor)).toBe("final");
    expect(discord.reactions.get(anchor)).toEqual(["⭐", "👀", "✅"]);
    expect(await f.store.renders.pending()).toEqual([]);
    expect(await f.store.renders.outcome(dispatchId)).toBeUndefined();
    for (let pass = 0; pass < 3; pass++) await sweepOnce(cold);
    expect(discord.beforeRead).toHaveBeenCalledTimes(1);
    expect(discord.writes).toHaveLength(2);
    expect(discord.deleted).toEqual([]);
    expect(discord.nonces).toEqual([]);
  },
);

redisTest(
  "a preview that wins after 75 seconds and crashes before checkpoint is overwritten once",
  async () => {
    await using f = conversationFixture();
    const { discord, cold, dispatchId, message, land } = await delayedEdit(f);
    await expect(land()).rejects.toThrow("worker crashed before checkpoint");
    expect(discord.messages.get(message.anchorMessageId)).toBe("preview");
    discord.beforeRead.mockRejectedValueOnce({ status: 503 });
    await sweepOnce(cold);
    expect(await f.store.renders.outcome(dispatchId)).toBeUndefined();
    expect(await f.store.renders.pending()).toEqual([dispatchId]);
    await sweepOnce(cold);
    expect([...discord.messages]).toEqual([[message.anchorMessageId, "final"]]);
    expect(await f.store.renders.outcome(dispatchId)).toBe("applied");
    expect(discord.reactions.get(message.anchorMessageId)).toEqual(["⭐", "👀"]);
    await sweepOnce(cold);
    expect(discord.beforeRead).toHaveBeenCalledTimes(2);
    expect(discord.deleted).toEqual([]);
  },
);

redisTest(
  "a second crash after conversion retries the same final answer without a watch",
  async () => {
    await using f = conversationFixture();
    const { discord, cold, dispatchId, message, land } = await delayedEdit(f);
    const crashing = createConversationStore({ redis: f.redis });
    crashing.render.checkpoint = async () => panic("crash after conversion");
    await expect(applyLatest({ ...cold.deps, store: crashing }, dispatchId)).rejects.toThrow(
      "crash after conversion",
    );
    expect(await f.store.renders.pending()).toEqual([dispatchId]);
    expect(await f.store.renders.outcome(dispatchId)).toBeUndefined();
    await land();
    await sweepOnce(cold);
    expect(discord.messages.get(message.anchorMessageId)).toBe("final");
    expect(discord.writes.at(-1)?.body).toEqual(discord.writes[0]?.body);
    expect(discord.reactions.get(message.anchorMessageId)).toEqual(["⭐", "👀"]);
    expect(await f.store.renders.outcome(dispatchId)).toBe("applied");
    expect(
      await f.redis.exists(
        renderWatchKey(dispatchId),
        renderRepaintKey(dispatchId),
        renderWritesKey(dispatchId),
      ),
    ).toBe(0);
  },
);

redisTest(
  "a confirmed moderator deletion during recovery ends the dispatch without a new post",
  async () => {
    await using f = conversationFixture();
    const { discord, cold, dispatchId, message, land } = await delayedEdit(f);
    await expect(land()).rejects.toThrow("worker crashed before checkpoint");
    discord.messages.delete(message.anchorMessageId);
    discord.beforeRead.mockRejectedValueOnce({ status: 404 });
    await sweepOnce(cold);
    await sweepOnce(cold);
    expect(await f.store.renders.outcome(dispatchId)).toBe("discarded");
    expect(await f.store.renders.pending()).toEqual([]);
    expect(discord.beforeRead).toHaveBeenCalledTimes(1);
    expect(discord.nonces).toEqual([]);
    expect(await f.redis.exists(renderRepaintKey(dispatchId))).toBe(0);
  },
);

redisTest("a failed conversion cannot claim the final answer was applied", async () => {
  await using f = conversationFixture();
  const { discord, cold, dispatchId, land } = await delayedEdit(f);
  await expect(land()).rejects.toThrow("worker crashed before checkpoint");
  discord.beforePatch.mockRejectedValueOnce({ status: 503 });
  await sweepOnce(cold);
  expect(await f.store.renders.outcome(dispatchId)).toBeUndefined();
  expect(await f.store.renders.pending()).toEqual([dispatchId]);
  expect(await f.redis.pttl(renderRepaintKey(dispatchId))).toBeGreaterThan(0);
  await sweepOnce(cold);
  expect(await f.store.renders.outcome(dispatchId)).toBe("applied");
  expect(await f.store.renders.pending()).toEqual([]);
});

redisTest("the first sweep drains a persistent watch from a previous version", async () => {
  await using f = conversationFixture();
  const { store, redis } = f;
  const { dispatchId, park, message } = await startTurn(store);
  const flow = runtime(store);
  const anchor = message.anchorMessageId;
  await park();
  await applyLatest(flow.deps, dispatchId);
  await redis.eval(
    `
    redis.call("HSET",KEYS[1],"old",ARGV[1])
    redis.call("ZADD",KEYS[2],9999999999,ARGV[2])
    redis.call("SET",KEYS[3],"watching")
    for i=4,6 do redis.call("PERSIST",KEYS[i]) end
    return 1`,
    [
      renderWatchKey(dispatchId),
      AGENT_RENDER_WATCH_KEY,
      renderOutcomeKey(dispatchId),
      renderIntentKey(dispatchId),
      renderTargetKey(dispatchId),
      renderProjectionKey(dispatchId),
    ],
    [anchor, renderMember(dispatchId)],
  );
  await sweepOnce(flow);
  expect(flow.discord.flags.get(anchor)).toBe(MessageFlags.IsComponentsV2);
  expect(await store.renders.outcome(dispatchId)).toBe("applied");
  expect(await redis.exists(AGENT_RENDER_WATCH_KEY, renderWatchKey(dispatchId))).toBe(0);
  for (const key of [renderIntentKey, renderTargetKey, renderProjectionKey, renderOutcomeKey]) {
    expect(await redis.pttl(key(dispatchId))).toBeGreaterThan(0);
  }
  await sweepOnce(flow);
  expect(flow.discord.beforeRead).toHaveBeenCalledTimes(1);
});

redisTest("an expired legacy write reservation preserves the original message", async () => {
  await using f = conversationFixture();
  const { dispatchId, park, message } = await startTurn(f.store);
  const { deps, discord } = runtime(f.store);
  discord.messages.set(message.anchorMessageId, "preview");
  await park();
  await f.redis.eval(
    'return redis.call("ZADD", KEYS[1], 0, "legacy")',
    [renderWritesKey(dispatchId)],
    [],
  );
  await applyLatest(deps, dispatchId);
  expect(discord.messages.get(message.anchorMessageId)).toBe("final");
  expect(discord.deleted).toEqual([]);
  expect(await f.store.renders.outcome(dispatchId)).toBe("applied");
  expect(await f.redis.exists(renderWritesKey(dispatchId))).toBe(0);
});

redisTest(
  "a permanent failure for a superseded preview cannot discard the parked final",
  async () => {
    await using f = conversationFixture();
    const { store } = f;
    const { dispatchId, streaming, park, parked, message } = await startTurn(store);
    const { deps, discord } = runtime(store);
    await store.render.publish(streaming);
    const rejecting = {
      ...deps.rest,
      editMessage: async () => {
        await park();
        return Result.err(
          new UpstreamError({ service: "discord", status: 400, detail: "bad preview" }),
        );
      },
    };
    await applyLatest({ ...deps, rest: rejecting }, dispatchId);
    expect(await store.renders.pending()).toEqual([dispatchId]);
    expect(await store.renders.outcome(dispatchId)).toBeUndefined();
    expect(await store.delivery.complete(parked)).toBe("pending");
    await applyLatest(deps, dispatchId);
    expect(discord.messages.get(message.anchorMessageId)).toBe("final");
    expect(await store.delivery.complete(parked)).toBe("completed");
  },
);

redisTest("a delayed renewal reply cannot let a paused painter overwrite the final", async () => {
  await using f = conversationFixture();
  const { store, redis } = f;
  const { dispatchId, streaming, park, message } = await startTurn(store);
  const { deps, discord } = runtime(store);
  await store.render.publish(streaming);
  const paused = createConversationStore({ redis });
  let now = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    paused.render.renew = async (id, token, target) => {
      const granted = await store.render.renew(id, token, target);
      expect(granted).toBe(true);
      await park();
      now += LeaseDuration.Paint;
      await redis.del(renderClaimKey(id));
      await applyLatest(deps, id);
      return granted;
    };
    await applyLatest({ ...deps, store: paused }, dispatchId);
  } finally {
    clock.mockRestore();
  }
  // The final blocks legacy edits even if the first painter pauses before submission.
  expect(discord.writes).toHaveLength(1);
  expect(discord.messages.get(message.anchorMessageId)).toBe("final");
  expect(discord.deleted).toEqual([]);
  expect(await store.renders.outcome(dispatchId)).toBe("applied");
});

redisTest(
  "an edit that reaches Discord after lease loss forces a repaint of the final",
  async () => {
    await using f = conversationFixture();
    const { store, redis } = f;
    const { dispatchId, streaming, park, message, parked } = await startTurn(store);
    const { deps, discord } = runtime(store);
    await store.render.publish(streaming);
    discord.beforePatch.mockImplementationOnce(async () => {
      await park();
      await redis.del(renderClaimKey(dispatchId));
    });
    await applyLatest(deps, dispatchId);
    expect(discord.messages.get(message.anchorMessageId)).toBe("preview");
    expect(await store.renders.pending()).toEqual([dispatchId]);
    expect(await store.delivery.complete(parked)).toBe("pending");
    await applyLatest(deps, dispatchId);
    expect(discord.messages.get(message.anchorMessageId)).toBe("final");
    expect(await store.renders.pending()).toEqual([]);
    expect(await store.delivery.complete(parked)).toBe("completed");
  },
);

redisTest(
  "coalescing a long request preserves the complete correction within the wire budget",
  async () => {
    await using f = conversationFixture();
    const { store } = f;
    const { continuationKey, dispatchId, message } = await startTurn(store, "a".repeat(3998));
    await store.delivery.confirmSession(continuationKey, dispatchId, message.messageId, "session");
    const flow = runtime(store);
    const correction = { ...message, content: "b", messageId: "99999999999999704" };
    expect(await submitMessage(flow, correction)).toEqual(Result.ok(undefined));
    const queued = decodeDeliveryPayload(
      await f.redis.eval(
        'return redis.call("LINDEX", KEYS[1], 0)',
        [pendingKey(continuationKey)],
        [],
      ),
    );
    expect(queued).toMatchObject({ value: { content: "a".repeat(3997) + "\n\nb" } });
    expect(flow.sendSteer).toHaveBeenCalledTimes(1);
  },
);

redisTest(
  "a duplicate Discord message cannot interrupt the turn without enqueuing a replacement",
  async () => {
    await using f = conversationFixture();
    const { store } = f;
    const { continuationKey, dispatchId, message } = await startTurn(store);
    await store.delivery.confirmSession(continuationKey, dispatchId, message.messageId, "session");
    const flow = runtime(store);
    expect(await submitMessage(flow, message)).toEqual(Result.ok(undefined));
    expect(await store.deliveries.queueDepth(continuationKey, true)).toBe(0);
    expect(flow.sendSteer).not.toHaveBeenCalled();
  },
);
