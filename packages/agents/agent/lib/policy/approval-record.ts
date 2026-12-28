import { UserRole, type UserRole as UserRoleValue } from "@repo/shared/discord";
import { Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";
import { z } from "zod";

import { storedJson } from "../schema.ts";
import { RiskLevel, type RiskLevel as RiskLevelValue } from "./types.ts";

const APPROVAL_TTL_SECONDS = 15 * 60;

export interface SecondPartyApprovalRecord {
  readonly domain: string;
  readonly requesterUserId: string;
  readonly mode: "second-party";
  readonly minApproverRole: Exclude<UserRoleValue, typeof UserRole.Public>;
  readonly tool: string;
  readonly risk: RiskLevelValue;
}

/** Redis can return either the decoded record or its JSON text. */
const secondPartyApprovalSchema = storedJson(
  z.strictObject({
    domain: z.string().min(1),
    requesterUserId: z.string(),
    mode: z.literal("second-party"),
    minApproverRole: z.enum(UserRole).exclude(["Public"]),
    tool: z.string(),
    risk: z.enum(RiskLevel),
  }),
);

function approvalPolicyKey(sessionId: string, callId: string): string {
  return `policy:approval:${sessionId}:${callId}`;
}

/** Bind every second-party decision to the specific session and pending tool call. */
export class ApprovalPolicyStore {
  private readonly redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  async putSecondParty(
    sessionId: string,
    callId: string,
    record: SecondPartyApprovalRecord,
  ): Promise<Result<void, Transient>> {
    return Result.tryPromise({
      try: async () => {
        await this.redis.set(approvalPolicyKey(sessionId, callId), record, {
          ex: APPROVAL_TTL_SECONDS,
        });
      },
      catch: (cause) =>
        new Transient({ operation: "persist second-party approval policy", detail: String(cause) }),
    });
  }

  async read(
    sessionId: string,
    callId: string,
  ): Promise<Result<SecondPartyApprovalRecord | undefined, Transient>> {
    const value = await Result.tryPromise({
      try: async () => await this.redis.get(approvalPolicyKey(sessionId, callId)),
      catch: (cause) =>
        new Transient({ operation: "read second-party approval policy", detail: String(cause) }),
    });
    if (Result.isError(value)) return value;
    if (value.value === null || value.value === undefined) return Result.ok(undefined);
    const parsed = secondPartyApprovalSchema.safeParse(value.value);
    if (parsed.success) return Result.ok(parsed.data);
    return Result.err(
      new Transient({
        operation: "decode second-party approval policy",
        detail: z.prettifyError(parsed.error),
      }),
    );
  }
}
