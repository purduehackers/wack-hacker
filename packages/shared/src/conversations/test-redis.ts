/** @fileoverview Run conversation tests on loopback Redis with one disposable key prefix per fixture. */
import { test } from "bun:test";

import { panic } from "better-result";

import { getRedis, type RedisClient } from "../redis/client.ts";
import { createConversationStore } from "./store.ts";

const url = process.env["REDIS_TEST_URL"];
export const redisTest = test.skipIf(url === undefined);

function database() {
  const target = url && URL.parse(url);
  if (
    !url ||
    !target ||
    target.protocol !== "redis:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)
  ) {
    return panic("Set REDIS_TEST_URL to an isolated loopback Redis server");
  }
  return getRedis({ url });
}

/** Prefix global indexes too, so another test's pending work never enters our assertions. */
export function conversationFixture() {
  const touched = new Set<string>();
  const db = database();
  const id = crypto.randomUUID();
  function scopedKey(name: string) {
    const scoped = `conversation-test:${id}:${name}`;
    touched.add(scoped);
    return scoped;
  }
  const redis: RedisClient = {
    get: (name) => db.get(scopedKey(name)),
    set: (name, value, options) => db.set(scopedKey(name), value, options),
    del: (...keys) => db.del(...keys.map(scopedKey)),
    eval: (script, keys, argv) => db.eval(script, keys.map(scopedKey), argv),
    pttl: (name) => db.pttl(scopedKey(name)),
    smembers: (name) => db.smembers(scopedKey(name)),
    srem: (name, ...members) => db.srem(scopedKey(name), ...members),
    sadd: (name, ...members) => db.sadd(scopedKey(name), ...members),
    sismember: (name, member) => db.sismember(scopedKey(name), member),
    scard: (name) => db.scard(scopedKey(name)),
    expire: (name, seconds) => db.expire(scopedKey(name), seconds),
    exists: (...keys) => db.exists(...keys.map(scopedKey)),
    incrby: (name, amount) => db.incrby(scopedKey(name), amount),
    llen: (name) => db.llen(scopedKey(name)),
  };
  return {
    redis,
    store: createConversationStore({ redis }),
    async [Symbol.asyncDispose]() {
      if (touched.size) await db.del(...touched);
    },
  };
}
