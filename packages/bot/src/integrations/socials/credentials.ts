import { RecoveryRequired, Transient } from "@repo/shared/errors";
import { stored } from "@repo/shared/json";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

import { socialError } from "./sanitize.ts";
import { createInstagramClient } from "./sources/instagram.ts";
import type { SocialFetch, SocialResult } from "./types.ts";

const DAY_MS = 24 * 60 * 60_000;
export interface InstagramConfig {
  readonly accountId: string;
  readonly token: string;
}
const credentialSchema = z.object({
  revision: z.string(),
  token: z.string().min(1),
  refreshAt: z.number(),
  expiresAt: z.number().optional(),
});

const SAVE_REFRESH = `
local raw = redis.call('GET', KEYS[1])
if not raw or cjson.decode(raw).revision ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1`;

export interface InstagramCredentials {
  readonly current: () => SocialResult<string>;
  readonly refresh: () => SocialResult;
}

/** Redis holds the refreshed token across container restarts. Never log this record. */
export function createInstagramCredentials(options: {
  readonly redis: Pick<RedisClient, "get" | "set" | "eval">;
  readonly namespace: string;
  readonly accountId: string;
  readonly bootstrapToken: string;
  readonly request?: SocialFetch;
}): InstagramCredentials {
  const key = `${options.namespace}:instagram:${options.accountId}:credential`;
  const seed = (): z.output<typeof credentialSchema> => ({
    revision: crypto.randomUUID(),
    token: options.bootstrapToken,
    refreshAt: Date.now() + 25 * 60 * 60_000,
  });
  const apiFor = (token: string) =>
    createInstagramClient({
      accountId: options.accountId,
      token: async () => Result.ok(token),
      request: options.request,
    });
  const load = () =>
    Result.gen(async function* () {
      const raw = yield* Result.await(
        Result.tryPromise({ try: () => options.redis.get(key), catch: socialError }),
      );
      if ((raw ?? undefined) === undefined) return Result.ok(seed());
      const parsed = stored(credentialSchema).safeParse(raw);
      if (!parsed.success) {
        return Result.err(
          new RecoveryRequired({
            operation: "Instagram credentials",
            detail: "stored credential is invalid",
            remediation: "replace the token following docs/plans/socials.md",
          }),
        );
      }
      return Result.ok(parsed.data);
    });
  return {
    current: () =>
      Result.gen(async function* () {
        const state = yield* Result.await(load());
        if (state.expiresAt !== undefined && state.expiresAt <= Date.now()) {
          return Result.err(
            new RecoveryRequired({
              operation: "Instagram credentials",
              detail: "token expired",
              remediation: "replace the token following docs/plans/socials.md",
            }),
          );
        }
        return Result.ok(state.token);
      }),
    refresh: () =>
      Result.gen(async function* () {
        yield* Result.await(
          Result.tryPromise({
            try: () => options.redis.set(key, JSON.stringify(seed()), { nx: true }),
            catch: socialError,
          }),
        );
        const state = yield* Result.await(load());
        if (state.refreshAt > Date.now()) return Result.ok();
        const api = apiFor(state.token);
        yield* Result.await(api.identity());
        const next = yield* Result.await(api.refresh());
        const now = Date.now();
        const replacement = {
          revision: crypto.randomUUID(),
          token: next.token,
          refreshAt: now + Math.min(30 * DAY_MS, next.expiresIn * 500),
          expiresAt: now + next.expiresIn * 1_000,
        };
        const saved = yield* Result.await(
          Result.tryPromise({
            try: () =>
              options.redis.eval(
                SAVE_REFRESH,
                [key],
                [state.revision, JSON.stringify(replacement)],
              ),
            catch: socialError,
          }),
        );
        if (saved !== 1)
          return Result.err(
            new Transient({
              operation: "Instagram refresh",
              detail: "credential changed concurrently; using the latest stored token",
            }),
          );
        return Result.ok();
      }),
  };
}
