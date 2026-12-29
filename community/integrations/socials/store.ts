/** @fileoverview Keep queue state in Redis and use a short lease to fence concurrent workers. */
import { Result } from "better-result";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../shared/core/discord/index.ts";
import { RecoveryRequired, Transient } from "../../../shared/core/errors.ts";
import { stored } from "../../../shared/core/json.ts";
import type { RedisClient } from "../../../shared/core/redis/client.ts";
import { discordId } from "../../../shared/discord-ids.ts";
import { socialError } from "./sanitize.ts";
import { socialPostSchema } from "./schemas.ts";
import type { SocialResult, SocialSource } from "./types.ts";

export const SOCIALS_NAMESPACE = `socials:v1:${DISCORD_GUILD_ID}`;

const pendingSchema = z
  .object({
    post: socialPostSchema,
    attempts: z.int().nonnegative(),
    retryAt: z.number(),
    attemptedAt: z.number().optional(),
    nonce: z
      .string()
      .regex(/^[a-f0-9]{25}$/u)
      .optional(),
    messageId: discordId.optional(),
    publishAttemptedAt: z.number().optional(),
    recoveries: z.int().nonnegative().optional(),
  })
  .refine(
    (entry) =>
      (entry.attemptedAt !== undefined ||
        (!entry.nonce && !entry.recoveries && !entry.messageId)) &&
      (entry.publishAttemptedAt === undefined || (!!entry.messageId && !!entry.nonce)),
  );
export type SocialPending = z.output<typeof pendingSchema>;
export const socialStateSchema = z.object({
  version: z.literal([1, 2]),
  account: z.string(),
  baselineAt: z.number(),
  checkedAt: z.number(),
  pollRetryAt: z.number().default(0),
  knownIds: z.array(z.string()),
  pending: z
    .array(pendingSchema)
    .refine((rows) => new Set(rows.map(({ post }) => post.id)).size === rows.length),
});
export type SocialState = z.output<typeof socialStateSchema>;

export interface SocialLease {
  readonly load: () => SocialResult<SocialState | undefined>;
  readonly save: (state: SocialState) => SocialResult;
  readonly renew: () => SocialResult;
}
export interface SocialStore {
  readonly run: (
    source: SocialSource,
    action: (lease: SocialLease) => SocialResult,
  ) => SocialResult;
}

const LEASE_MS = 120_000;
const SAVE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('SET', KEYS[3], '1')
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;
const RENEW = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;
const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

function checkLease(saved: unknown): Result<void, Transient> {
  if (saved === 1) return Result.ok(undefined);
  return Result.err(
    new Transient({
      operation: "socials state",
      detail: "lease expired; retry with current state",
    }),
  );
}

/** Skip a tick when another worker owns the lease. Verify ownership on every write. */
export function createSocialStore(
  redis: Pick<RedisClient, "get" | "set" | "eval">,
  namespace: string,
): SocialStore {
  return {
    run: async (source, action) => {
      const key = `${namespace}:${source.id}:${source.account}`;
      const lock = `${key}:lock`;
      const holder = crypto.randomUUID();
      const acquired = await Result.tryPromise({
        try: () => redis.set(lock, holder, { nx: true, px: LEASE_MS }),
        catch: socialError,
      });
      if (Result.isError(acquired)) return acquired;
      if (acquired.value !== "OK") return Result.ok(undefined);
      try {
        return await action({
          load: async () => {
            const raw = await Result.tryPromise({ try: () => redis.get(key), catch: socialError });
            if (Result.isError(raw)) return raw;
            if ((raw.value ?? undefined) === undefined) {
              const marker = await Result.tryPromise({
                try: () => redis.get(key + ":initialized"),
                catch: socialError,
              });
              if (Result.isError(marker)) return marker;
              if ((marker.value ?? undefined) === undefined) return Result.ok(undefined);
              return Result.err(
                new RecoveryRequired({
                  operation: `${source.id} state`,
                  detail: "missing queue for an initialized feed",
                  remediation: "restore all pending posts and checkpoints from backup",
                }),
              );
            }
            const parsed = stored(socialStateSchema).safeParse(raw.value);
            if (!parsed.success || parsed.data.account !== source.account) {
              return Result.err(
                new RecoveryRequired({
                  operation: `${source.id} state`,
                  detail: "invalid stored baseline",
                  remediation: "restore the state before enabling delivery",
                }),
              );
            }
            return Result.ok(parsed.data);
          },
          save: async (state) => {
            const parsed = socialStateSchema.safeParse(state);
            if (!parsed.success) return Result.err(socialError(parsed.error));
            // An overlapping v1 worker strips the crosspost reservation. Fence it until all
            // in-flight posts settle, then restore rollback compatibility without a new queue.
            parsed.data.version = parsed.data.pending.some((row) => row.attemptedAt !== undefined)
              ? 2
              : 1;
            const saved = await Result.tryPromise({
              try: () =>
                redis.eval(
                  SAVE,
                  [lock, key, key + ":initialized"],
                  [holder, JSON.stringify(parsed.data), LEASE_MS],
                ),
              catch: socialError,
            });
            return saved.andThen(checkLease);
          },
          renew: async () => {
            const renewed = await Result.tryPromise({
              try: () => redis.eval(RENEW, [lock], [holder, LEASE_MS]),
              catch: socialError,
            });
            return renewed.andThen(checkLease);
          },
        });
      } finally {
        // The lease expires even if Redis cannot release it now. Keep the original result.
        await Result.tryPromise({
          try: () => redis.eval(RELEASE, [lock], [holder]),
          catch: socialError,
        });
      }
    },
  };
}
