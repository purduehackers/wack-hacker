/** @fileoverview Keep the conformance namespace local and remove its receipts after each test. */

import { panic } from "better-result";
import { RedisClient } from "bun";

/** Each fixture uses a separate lease, even when CI shares a single disposable Redis server. */
export function fixture() {
  const url = URL.parse(process.env.REDIS_TEST_URL ?? "");
  if (url?.protocol !== "redis:" || url.hostname !== "127.0.0.1")
    return panic("Use a disposable loopback REDIS_TEST_URL on 127.0.0.1");
  const redis = new RedisClient(url.href);
  const namespace = crypto.randomUUID();
  return {
    redis,
    namespace,
    url: url.href,
    lease: "{" + namespace + "}:writer",
    async [Symbol.asyncDispose]() {
      const keys = await redis.keys("{" + namespace + "}:*");
      if (keys.length) await redis.del(...keys);
      redis.close();
    },
  };
}
