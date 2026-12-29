/** @fileoverview Preserve the latest Instagram token across processes and releases. */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import { z } from "zod";

import { Forbidden, RecoveryRequired, Transient } from "../../../shared/core/errors.ts";
import { stored } from "../../../shared/core/json.ts";
import type { RedisClient } from "../../../shared/core/redis/client.ts";
import { createInstagramClient, instagramToken } from "./sources/instagram.ts";
import type { SocialFetch, SocialResult } from "./types.ts";

const DAY_MS = 24 * 60 * 60_000;
export interface InstagramConfig {
  readonly accountId: string;
  readonly token: string;
  readonly allowRefresh?: boolean | undefined;
}
const header = {
  revision: z.string().min(1),
  refreshAt: z.int().nonnegative(),
};
const credentialSchema = z.discriminatedUnion("phase", [
  z.strictObject({ ...header, phase: z.literal("bootstrap") }),
  z.strictObject({ ...header, phase: z.literal("pending") }),
  z.strictObject({
    ...header,
    phase: z.literal("active"),
    token: instagramToken,
    expiresAt: z.int().positive(),
  }),
]);
type Credential = z.output<typeof credentialSchema>;

const SAVE_REFRESH = `
local raw = redis.call('GET', KEYS[1])
if not raw or cjson.decode(raw).revision ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1`;

export interface InstagramCredentials {
  readonly current: () => SocialResult<string>;
  readonly refresh: (recheck?: () => Promise<boolean>) => SocialResult;
}

function recovery(detail: string) {
  return new RecoveryRequired({
    operation: "Instagram credentials",
    detail,
    remediation: "verify the configured account and install a fresh bootstrap token",
  });
}

function unavailable() {
  return new Transient({
    operation: "Instagram credentials",
    detail: "credential store unavailable",
  });
}

type Store = Pick<RedisClient, "get" | "set" | "eval">;

function credentialStore(redis: Store, key: string) {
  const seed = (): Credential => ({
    phase: "bootstrap",
    revision: crypto.randomUUID(),
    refreshAt: Date.now() + 25 * 60 * 60_000,
  });
  const load = () =>
    Result.gen(async function* () {
      const raw = yield* Result.await(
        Result.tryPromise({ try: () => redis.get(key), catch: unavailable }),
      );
      if ((raw ?? undefined) === undefined) return Result.ok(seed());
      const previous = z
        .strictObject({
          ...header,
          token: instagramToken,
          expiresAt: z.int().positive().optional(),
        })
        .transform((entry): Credential =>
          entry.expiresAt
            ? { ...entry, expiresAt: entry.expiresAt, phase: "active" }
            : { phase: "bootstrap", revision: entry.revision, refreshAt: entry.refreshAt },
        );
      const parsed = stored(z.union([credentialSchema, previous])).safeParse(raw);
      if (!parsed.success) return Result.err(recovery("invalid stored credential"));
      if (parsed.data.phase === "pending")
        return Result.err(recovery("refresh outcome is unknown"));
      if (parsed.data.phase === "active" && parsed.data.expiresAt <= Date.now())
        return Result.err(recovery("stored credential expired"));
      return Result.ok(parsed.data);
    });
  const save = async (revision: string, next: Credential): SocialResult => {
    const result = await Result.tryPromise({
      try: () => redis.eval(SAVE_REFRESH, [key], [revision, JSON.stringify(next)]),
      catch: unavailable,
    });
    if (Result.isError(result)) return result;
    if (result.value !== 1)
      return Result.err(
        new Transient({
          operation: "Instagram refresh",
          detail: "credential changed concurrently",
        }),
      );
    return Result.ok();
  };
  return { load, save, seed };
}

/** A replacement bootstrap selects its own state, even while an old deployment drains. */
export function createInstagramCredentials(options: {
  readonly redis: Store;
  readonly namespace: string;
  readonly resumeExisting?: boolean;
  readonly accountId: string;
  readonly bootstrapToken: string;
  readonly allowRefresh?: boolean | undefined;
  readonly request?: SocialFetch;
}): InstagramCredentials {
  const bootstrap = instagramToken.safeParse(options.bootstrapToken);
  if (!bootstrap.success || !/^\d{1,32}$/u.test(options.accountId)) {
    const invalid = async () => Result.err(recovery("invalid account ID or bootstrap token"));
    return { current: invalid, refresh: invalid };
  }
  if (!z.literal(true).safeParse(options.allowRefresh).success)
    return {
      current: async () => Result.ok(bootstrap.data),
      refresh: async () =>
        Result.err(
          new Forbidden({ subject: "Instagram", required: "token rotation", actual: "read-only" }),
        ),
    };

  const fingerprint = createHash("sha256").update(bootstrap.data).digest("hex");
  const original = `${options.namespace}:instagram:${options.accountId}:credential`;
  const key = options.resumeExisting ? original : original + ":" + fingerprint;
  const { load, save, seed } = credentialStore(options.redis, key);
  return {
    current: () =>
      Result.gen(async function* () {
        const state = yield* Result.await(load());
        return Result.ok(state.phase === "active" ? state.token : bootstrap.data);
      }),
    refresh: (recheck) =>
      Result.gen(async function* () {
        yield* Result.await(
          Result.tryPromise({
            try: () => options.redis.set(key, JSON.stringify(seed()), { nx: true }),
            catch: unavailable,
          }),
        );
        const state = yield* Result.await(load());
        if (state.refreshAt > Date.now()) return Result.ok();
        const api = yield* Result.await(
          createInstagramClient({
            accountId: options.accountId,
            token: async () => Result.ok(state.phase === "active" ? state.token : bootstrap.data),
            allowRefresh: true,
            request: options.request,
          }),
        );
        if (
          recheck &&
          !(yield* Result.await(Result.tryPromise({ try: recheck, catch: unavailable })))
        )
          return Result.err(
            new Transient({ operation: "Instagram refresh", detail: "writer lease lost" }),
          );
        // A crash after this reservation must never cause a second rotation.
        const revision = crypto.randomUUID();
        yield* Result.await(
          save(state.revision, { revision, refreshAt: state.refreshAt, phase: "pending" }),
        );
        const result = await api.refresh();
        if (Result.isError(result)) {
          const rejected =
            result.error._tag === "RateLimited" ||
            (result.error._tag === "UpstreamError" &&
              [400, 401, 403, 404].includes(result.error.status));
          if (!rejected) return Result.err(recovery("refresh outcome is unknown"));
          yield* Result.await(save(revision, { ...state, revision: crypto.randomUUID() }));
          return Result.err(result.error);
        }
        const now = Date.now();
        const replacement: Credential = {
          phase: "active",
          revision: crypto.randomUUID(),
          token: result.value.access_token,
          refreshAt: now + Math.min(30 * DAY_MS, result.value.expires_in * 500),
          expiresAt: now + result.value.expires_in * 1_000,
        };
        yield* Result.await(save(revision, replacement));
        return Result.ok();
      }),
  };
}
