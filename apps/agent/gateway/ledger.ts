/** @fileoverview Fence the Discord writer and preserve unfinished deliveries across daemon restarts. */

import { redisClient } from "@wack/io/redis.ts";
import { Result } from "better-result";
import type { RedisClient } from "bun";
import { z } from "zod";

import { deliveryEmbeds } from "../lib/embed-queue.ts";

const owned = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end\n";
const unchanged = "if redis.call('HGET', KEYS[2], ARGV[2]) ~= ARGV[3] then return 0 end\n";
const entries = z.array(z.tuple([z.string(), z.string()]));
const terminal = z.enum(["delivered", "retired", "uncertain"]);
export type Outcome = z.output<typeof terminal>;

/** Each daemon instance owns a different token, even when two deployments overlap. */
export class Ledger {
  readonly #redis: RedisClient;
  readonly #token = crypto.randomUUID();
  readonly #lease: string;
  readonly #pending: string;
  #fenced = false;

  constructor(redis: RedisClient, namespace: string) {
    this.#redis = redis;
    this.#lease = `{${namespace}}:writer`;
    this.#pending = `{${namespace}}:pending`;
  }

  /** The owner check must share the same Redis operation as the read or mutation. */
  async #run(script: string, id = "", ...args: string[]) {
    if (this.#fenced) return Result.ok(0);
    const keys = [this.#lease, this.#pending, `${this.#pending}:done:${id}`];
    const result = await Result.tryPromise(() =>
      this.#redis.eval(owned + script, keys.length, ...keys, this.#token, id, ...args),
    );
    return this.#fenced ? Result.ok(0) : result;
  }

  async #apply(script: string, ...args: string[]): Promise<boolean> {
    const result = await this.#run(script, ...args);
    return !this.#fenced && Result.isOk(result) && result.value === 1;
  }

  /** Providers can stage cards for one request, but cannot post the bot's reply. */
  async embeds(source: string) {
    return deliveryEmbeds(redisClient(this.#redis), source);
  }

  /** Only the leader may log in to Discord. */
  async acquire(): Promise<boolean> {
    if (this.#fenced) return false;
    const result = await Result.tryPromise(() =>
      this.#redis.set(this.#lease, this.#token, "NX", "EX", 30),
    );
    if (Result.isError(result) || result.value !== "OK") return false;
    if (!this.#fenced) return true;
    await this.release();
    return false;
  }

  /** A lost heartbeat stops this instance before the next Discord operation. */
  async renew(): Promise<boolean> {
    return this.#apply("return redis.call('EXPIRE', KEYS[1], 30)");
  }

  /** Stop late callbacks before the client disconnects, even if Redis is unavailable. */
  fence() {
    this.#fenced = true;
  }

  /** A late shutdown cannot release another daemon's lease. */
  async release(): Promise<void> {
    this.fence();
    await Result.tryPromise(() =>
      this.#redis.eval(owned + "return redis.call('DEL', KEYS[1])", 1, this.#lease, this.#token),
    );
  }

  /** Branches and task summaries share the delivery lease and expire independently. */
  async read(key: string): Promise<string | undefined> {
    const result = await this.#run("return redis.call('GET', KEYS[3])", "state:" + key);
    return z.string().safeParse(Result.isOk(result) ? result.value : false).data;
  }

  /** Compare the whole bounded record so concurrent conversations cannot lose an edge. */
  async cas(
    key: string,
    expected: string | undefined,
    next: string | undefined,
    ttlSeconds: number,
  ) {
    return this.#apply(
      `local before = redis.call('GET', KEYS[3])
       if (before or '') ~= ARGV[3] then return 0 end
       if ARGV[4] == '' then return redis.call('DEL', KEYS[3]) end
       redis.call('SET', KEYS[3], ARGV[4], 'EX', ARGV[5])
       return 1`,
      "state:" + key,
      expected ?? "",
      next ?? "",
      String(ttlSeconds),
    );
  }

  /** A duplicate event must never replace a pending or completed reply. */
  async admit(id: string, value: string, fragments: string[] = []): Promise<boolean> {
    return this.#apply(
      `if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
       for i = 4, #ARGV do
         if redis.call('HEXISTS', KEYS[2], ARGV[i]) == 1 or
            redis.call('EXISTS', KEYS[2] .. ':done:' .. ARGV[i]) == 1 then return 0 end
       end
       if redis.call('HSETNX', KEYS[2], ARGV[2], ARGV[3]) == 0 then return 0 end
       for i = 4, #ARGV do redis.call('SET', KEYS[2] .. ':done:' .. ARGV[i], 1, 'EX', 86400) end
       return 1`,
      id,
      value,
      ...fragments,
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

  /** Fragment markers and receipts written by older gateways do not prove delivery. */
  async outcome(id: string): Promise<Outcome | undefined> {
    const result = await this.#run("return redis.call('GET', KEYS[3])", id);
    return terminal.safeParse(Result.isOk(result) ? result.value : undefined).data;
  }

  /** Commit the receipt in the same fenced operation that removes the pending row. */
  async finish(id: string, expected: string, outcome: Outcome = "retired"): Promise<boolean> {
    return this.#apply(
      unchanged +
        `redis.call('SET', KEYS[3], ARGV[4], 'EX', 86400)
        return redis.call('HDEL', KEYS[2], ARGV[2])`,
      id,
      expected,
      outcome,
    );
  }
}
