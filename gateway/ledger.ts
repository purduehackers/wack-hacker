/** @fileoverview Fence the Discord writer and preserve unfinished deliveries across daemon restarts. */
import { Result } from "better-result";
import type { RedisClient } from "bun";
import { z } from "zod";

const owned = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end\n";
const unchanged = "if redis.call('HGET', KEYS[2], ARGV[2]) ~= ARGV[3] then return 0 end\n";
const entries = z.array(z.tuple([z.string(), z.string()]));

/** Each daemon instance owns a different token, even when two deployments overlap. */
export class Ledger {
  readonly #redis: RedisClient;
  readonly #token = crypto.randomUUID();
  readonly #lease: string;
  readonly #pending: string;

  constructor(redis: RedisClient, namespace: string) {
    this.#redis = redis;
    this.#lease = `{${namespace}}:writer`;
    this.#pending = `{${namespace}}:pending`;
  }

  /** The owner check must share the same Redis operation as the read or mutation. */
  #run(script: string, id = "", ...args: string[]) {
    const keys = [this.#lease, this.#pending, `${this.#pending}:done:${id}`];
    return Result.tryPromise(() =>
      this.#redis.eval(owned + script, keys.length, ...keys, this.#token, id, ...args),
    );
  }

  async #apply(script: string, ...args: string[]): Promise<boolean> {
    const result = await this.#run(script, ...args);
    return Result.isOk(result) && result.value === 1;
  }

  /** Only the leader may log in to Discord. */
  async acquire(): Promise<boolean> {
    const result = await Result.tryPromise(() =>
      this.#redis.set(this.#lease, this.#token, "NX", "EX", 30),
    );
    return Result.isOk(result) && result.value === "OK";
  }

  /** A lost heartbeat stops this instance before the next Discord operation. */
  async renew(): Promise<boolean> {
    return this.#apply("return redis.call('EXPIRE', KEYS[1], 30)");
  }

  /** A late shutdown cannot release another daemon's lease. */
  async release(): Promise<void> {
    await this.#apply("return redis.call('DEL', KEYS[1])");
  }

  /** A duplicate event must never replace a pending or completed reply. */
  async admit(id: string, value: string): Promise<boolean> {
    return this.#apply(
      `if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
       return redis.call('HSETNX', KEYS[2], ARGV[2], ARGV[3])`,
      id,
      value,
    );
  }

  /** Only the new owner may resume pending work after a restart. */
  async entries(): Promise<[string, string][]> {
    const result = await this.#run(`local fields = redis.call('HGETALL', KEYS[2])
      local rows = {}
      for i = 1, #fields, 2 do rows[#rows + 1] = {fields[i], fields[i+1]} end
      return rows`);
    if (Result.isError(result)) return [];
    return entries.safeParse(result.value).data ?? [];
  }

  /** A late update must not overwrite a newer result. */
  async replace(id: string, expected: string, next: string): Promise<boolean> {
    return this.#apply(
      unchanged + "redis.call('HSET', KEYS[2], ARGV[2], ARGV[4]) return 1",
      id,
      expected,
      next,
    );
  }

  /** Preserve the source receipt for a day after the terminal Discord acknowledgement. */
  async finish(id: string, expected: string): Promise<boolean> {
    return this.#apply(
      unchanged +
        `redis.call('SET', KEYS[3], 1, 'EX', 86400)
        return redis.call('HDEL', KEYS[2], ARGV[2])`,
      id,
      expected,
    );
  }
}
