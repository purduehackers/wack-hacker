/** @fileoverview Community workflows share the gateway's Bun Redis connection. */
import { panic, Result } from "better-result";
import { RedisClient as Socket } from "bun";
import { z } from "zod";

interface SetOptions {
  readonly nx?: boolean;
  readonly keepTtl?: boolean;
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

/** Lua can return arrays. Preserve snowflakes even when JavaScript can represent one exactly. */
function deserialize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(deserialize);
  const text = z.string().safeParse(value);
  if (!text.success || /^\d{15,22}$/u.test(text.data)) return value;
  const decoded = Result.try((): unknown => JSON.parse(text.data));
  if (Result.isError(decoded)) return text.data;
  const numeric = z.number().safeParse(decoded.value);
  if (numeric.success && String(numeric.data) !== text.data) return text.data;
  return decoded.value;
}

const setReply = z.literal("OK").nullable();
const countReply = z.int().nonnegative();

/** The caller owns the connection. A lease claim uses one atomic SET, including its expiry. */
export function redisClient(client: Socket) {
  return {
    async get(key: string) {
      return deserialize(await client.get(key));
    },
    async set(key: string, value: unknown, options: SetOptions = {}) {
      const args: (string | number)[] = [key, serialize(value)];
      if (options.nx) args.push("NX");
      if (options.keepTtl) args.push("KEEPTTL");
      if (options.ex !== undefined) args.push("EX", options.ex);
      if (options.px !== undefined) args.push("PX", options.px);
      const reply = setReply.safeParse(await client.send("SET", args));
      if (!reply.success) return panic("Unexpected SET reply from Redis");
      return reply.data;
    },
    del: (...keys: string[]) => client.del(...keys),
    expire: (key: string, seconds: number) => client.expire(key, seconds),
    async eval(script: string, scriptKeys: string[], argv: (string | number)[]) {
      return deserialize(await client.eval(script, scriptKeys.length, ...scriptKeys, ...argv));
    },
    incrby: (key: string, increment: number) => client.incrby(key, increment),
    sadd: (key: string, ...members: string[]) => client.sadd(key, ...members),
    smembers: (key: string) => client.smembers(key),
    srem: (key: string, ...members: string[]) => client.srem(key, ...members),
    scard: (key: string) => client.scard(key),
    async sismember(key: string, member: string) {
      return Number(await client.sismember(key, member));
    },
    async exists(...names: string[]) {
      const reply = countReply.safeParse(await client.send("EXISTS", names));
      if (!reply.success) return panic("Unexpected EXISTS reply from Redis");
      return reply.data;
    },
    pttl: (key: string) => client.pttl(key),
    llen: (key: string) => client.llen(key),
  };
}

export type RedisClient = ReturnType<typeof redisClient>;
