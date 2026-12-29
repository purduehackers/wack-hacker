/** @fileoverview Only one community client can claim commands, events or jobs across a deploy. */
import { Result } from "better-result";
import type { RedisClient } from "bun";
import { z } from "zod";

import { wackHackerId } from "../shared/core/discord/constants.ts";

const owned = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end\n";

/** The sandbox and the daemon must see one another's first claim during a handoff or rollback. */
function legacyKey(key: string) {
  return key
    .replace(/^community:schedule:/u, "bot:schedule:")
    .replace(/^community:event:/u, "dedup:");
}

/** A new process gets a new token. A late shutdown cannot release the next bot's lease. */
export class Ledger {
  readonly #redis: RedisClient;
  readonly #token = crypto.randomUUID();
  readonly #prefix: string;
  readonly #lease: string;
  readonly #production: boolean;
  #closed = false;

  constructor(redis: RedisClient, namespace: string) {
    this.#redis = redis;
    this.#production = namespace === "wack:" + wackHackerId;
    // Keep existing command, event and schedule receipts across the move.
    this.#prefix = "{" + namespace + "}:pending:done:state:";
    this.#lease = "{" + namespace + "}:community:writer";
  }

  async acquire() {
    if (this.#closed) return false;
    const result = await Result.tryPromise(() =>
      this.#redis.set(this.#lease, this.#token, "NX", "EX", 30),
    );
    if (Result.isError(result) || result.value !== "OK") return false;
    if (!this.#closed) return true;
    await this.release();
    return false;
  }

  async release() {
    this.#closed = true;
    await Result.tryPromise(() =>
      this.#redis.eval(owned + "return redis.call('DEL', KEYS[1])", 1, this.#lease, this.#token),
    );
  }

  /** Redis checks ownership in the same operation that records the receipt. */
  async #run(script: string, key: string, ...args: string[]) {
    if (this.#closed) return Result.ok(0);
    const targets = key ? [this.#lease, this.#prefix + key] : [this.#lease];
    if (this.#production && args[0] === "") {
      const shared = legacyKey(key);
      if (shared !== key) targets.push(shared);
    }
    const result = await Result.tryPromise(() =>
      this.#redis.eval(owned + script, targets.length, ...targets, this.#token, ...args),
    );
    return this.#closed ? Result.ok(0) : result;
  }

  async #apply(script: string, key: string, ...args: string[]) {
    const result = await this.#run(script, key, ...args);
    return !this.#closed && Result.isOk(result) && result.value === 1;
  }

  async renew() {
    return this.#apply("return redis.call('EXPIRE', KEYS[1], 30)", "");
  }

  async read(key: string) {
    const result = await this.#run("return redis.call('GET', KEYS[2])", key);
    return z.string().safeParse(Result.isOk(result) ? result.value : false).data;
  }

  async cas(key: string, expected: string | undefined, next: string, ttlSeconds: number) {
    return this.#apply(
      `local before = redis.call('GET', KEYS[2])
       if (before or '') ~= ARGV[2] then return 0 end
       if KEYS[3] and not redis.call('SET', KEYS[3], '1', 'EX', ARGV[4], 'NX') then return 0 end
       redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
       return 1`,
      key,
      expected ?? "",
      next,
      String(ttlSeconds),
    );
  }
}
