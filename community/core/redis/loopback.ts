/** @fileoverview Local rehearsals can close the socket to simulate a gateway restart. */
import { panic } from "better-result";
import { RedisClient } from "bun";

import { redisClient } from "../../../shared/core/redis/client.ts";

let socket: RedisClient | undefined;

/** Refuse to run failure simulations against a remote service. */
export function getRedis({ url }: { url: string }) {
  const target = URL.parse(url);
  if (!target || target.protocol !== "redis:" || target.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL");
  socket ??= new RedisClient(target.href);
  return redisClient(socket);
}

/** The next call opens a new connection to the same local database. */
export function closeRedis() {
  socket?.close();
  socket = undefined;
}
