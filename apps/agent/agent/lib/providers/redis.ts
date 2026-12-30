/**
 * @fileoverview Redis access for Eve tools in the Node.js serverless runtime. The daemons use Bun Redis.
 *
 * Keep existing keys and JSON wire values so data copied from Upstash remains
 * readable. Preserve automatic JSON decoding for readers that expect objects.
 * Lua commands retain their atomicity and receive the original keys and argv.
 */

import { panic, Result } from "better-result";
import { createClient } from "redis";
import { z } from "zod";

interface RedisSetFlags {
  NX?: true;
  EX?: number;
  PX?: number;
}

interface SetOptions {
  readonly nx?: boolean;
  readonly ex?: number;
  readonly px?: number;
}

/** Preserve raw strings and encode objects as JSON. */
function serialize(value: unknown): string {
  const text = z.string().safeParse(value);
  if (text.success) return text.data;
  const encoded = Result.try(() => JSON.stringify(value));
  if (Result.isError(encoded) || encoded.value === undefined)
    return panic("Redis values must be JSON serializable");
  return encoded.value;
}

/** Match the former client's JSON results without rounding numeric identifiers. */
function deserialize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deserialize);
  const text = z.string().safeParse(value);
  if (!text.success) return value;
  const decoded = Result.try((): unknown => JSON.parse(text.data));
  if (Result.isError(decoded)) return text.data;
  const numeric = z.number().safeParse(decoded.value);
  if (numeric.success && String(numeric.data) !== text.data) return text.data;
  return decoded.value;
}

function createRedis() {
  const client = createClient({
    url: process.env.REDIS_URL || panic("Redis is unavailable"),
    socket: { connectTimeout: 5000, reconnectStrategy: false },
    disableOfflineQueue: true,
  });
  client.on("error", () => console.error("Redis connection failed"));
  let connecting: Promise<unknown> | undefined;

  /** Share concurrent connection attempts. A later command can retry a failed connection. */
  async function ready() {
    if (!client.isOpen) {
      connecting ??= client.connect().finally(() => {
        connecting = undefined;
      });
    }
    await connecting;
    return client.withCommandOptions({ timeout: 5000 });
  }

  return {
    async get(key: string) {
      return deserialize(await (await ready()).get(key));
    },
    async set(key: string, value: unknown, options: SetOptions = {}) {
      const flags: RedisSetFlags = {};
      if (options.nx) flags.NX = true;
      if (options.ex !== undefined) flags.EX = options.ex;
      if (options.px !== undefined) flags.PX = options.px;
      return (await ready()).set(key, serialize(value), flags);
    },
    async del(...keys: string[]) {
      return (await ready()).del(keys);
    },
    async eval(script: string, scriptKeys: string[], argv: (string | number)[]) {
      return deserialize(
        await (await ready()).eval(script, { keys: scriptKeys, arguments: argv.map(String) }),
      );
    },
    async sadd(key: string, ...members: string[]) {
      return (await ready()).sAdd(key, members);
    },
    async srem(key: string, ...members: string[]) {
      return (await ready()).sRem(key, members);
    },
    async sismember(key: string, member: string) {
      return Number(await (await ready()).sIsMember(key, member));
    },
    async pttl(key: string) {
      return (await ready()).pTTL(key);
    },
  };
}

let cached: ReturnType<typeof createRedis> | undefined;

/** One lazy TCP/TLS connection per process, using the same URL in bot and agent. */
export function getRedis() {
  cached ??= createRedis();
  return cached;
}
