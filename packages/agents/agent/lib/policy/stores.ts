/** @fileoverview Store daily token counts and approval policies in Redis, and audit decisions in Turso. */

import { UserRole } from "@repo/shared/discord";
import { serializeError, Transient } from "@repo/shared/errors";
import { getRedis, type RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { z } from "zod";

import { env, tursoConfig } from "../../env.ts";
import { ADD_TOKENS_ONCE_SCRIPT, tokenChargeReceipt } from "../telemetry.ts";
import { ApprovalPolicyStore } from "./approval-record.ts";
import { AuditStore } from "./audit.ts";
import type { BudgetState, PolicyEvaluationContext, PolicyPrincipal } from "./types.ts";

const PUBLIC_DAILY_TOKEN_LIMIT = 250_000;
const TTL_SECONDS = 48 * 60 * 60;
const tokenCount = z.int().nonnegative();

function budgetKey(userId: string, now: Date): string {
  return `budget:tokens:${now.toISOString().slice(0, 10)}:${userId}`;
}

function budgetState(used: number | undefined, operation: string): Result<BudgetState, Transient> {
  if (used === undefined) {
    return Result.err(new Transient({ operation, detail: "budget counter is invalid" }));
  }
  return Result.ok({ used, limit: PUBLIC_DAILY_TOKEN_LIMIT });
}

/** Read or charge a user's daily budget. Redis failures let the caller apply its fallback policy. */
export class BudgetStore {
  private readonly redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  async read(userId: string): Promise<Result<BudgetState, Transient>> {
    const operation = "read AI token budget";
    const counter = await Result.tryPromise({
      try: () => this.redis.get(budgetKey(userId, new Date())),
      catch: (cause) => new Transient({ operation, detail: String(cause) }),
    });
    if (Result.isError(counter)) return counter;
    return budgetState(tokenCount.safeParse(counter.value ?? 0).data, operation);
  }

  async add(
    userId: string,
    tokens: number,
    eventId: string,
    at: Date,
  ): Promise<Result<BudgetState, Transient>> {
    const operation = "record AI token usage";
    const key = budgetKey(userId, at);
    const receipt = await Result.tryPromise({
      try: () =>
        this.redis.eval(
          ADD_TOKENS_ONCE_SCRIPT,
          [key, `${key}:events`],
          [Math.max(0, Math.trunc(tokens)), TTL_SECONDS, eventId],
        ),
      catch: (cause) => new Transient({ operation, detail: String(cause) }),
    });
    if (Result.isError(receipt)) return receipt;
    return budgetState(tokenChargeReceipt.safeParse(receipt.value).data?.[0], operation);
  }
}

let redisStores:
  | {
      readonly approval: ApprovalPolicyStore;
      readonly budget: BudgetStore;
    }
  | undefined;
let auditStore: AuditStore | undefined;

function stores() {
  if (redisStores !== undefined) return redisStores;
  const redis = getRedis({ url: env.REDIS_URL });
  redisStores = {
    approval: new ApprovalPolicyStore(redis),
    budget: new BudgetStore(redis),
  };
  return redisStores;
}

/** Share pending approvals across policy handlers. */
export function getApprovalPolicyStore(): ApprovalPolicyStore {
  return stores().approval;
}

/** Use the same budget store for capability checks and usage reports. */
export function getBudgetStore(): BudgetStore {
  return stores().budget;
}

/** Defer libSQL until an action needs an audit row. */
export function getAuditStore(): AuditStore {
  auditStore ??= new AuditStore(tursoConfig());
  return auditStore;
}

/** Only public users have a daily limit. A Redis outage skips the budget check alone. */
export async function readBudgetContext(
  principal: PolicyPrincipal,
  label: string,
): Promise<PolicyEvaluationContext> {
  if (principal.role !== UserRole.Public) return {};
  const budget = await getBudgetStore().read(principal.userId);
  if (Result.isError(budget)) {
    console.warn(`${label} budget lookup unavailable`, serializeError(budget.error));
    return {};
  }
  return { budget: budget.value };
}
