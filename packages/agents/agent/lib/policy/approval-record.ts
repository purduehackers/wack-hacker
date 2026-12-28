import { UserRole, type UserRole as UserRoleValue } from "@repo/shared/discord";
import { Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import { storedJson } from "../schema.ts";
import { RiskLevel, type RiskLevel as RiskLevelValue } from "./types.ts";

const APPROVAL_TTL_SECONDS = 15 * 60;

export interface SecondPartyApprovalRecord {
  readonly requesterUserId: string;
  readonly mode: "second-party";
  readonly minApproverRole: Exclude<UserRoleValue, typeof UserRole.Public>;
  readonly tool: string;
  readonly risk: RiskLevelValue;
}

/**
 * Exactly what `putSecondParty` writes. Upstash may return it as the stored JSON
 * text rather than an object, so `storedJson` accepts both forms; the previous
 * hand-written decoder rejected the text form outright.
 */
const secondPartyApprovalSchema = storedJson(
  z.strictObject({
    requesterUserId: z.string(),
    mode: z.literal("second-party"),
    minApproverRole: z.enum(UserRole).exclude(["Public"]),
    tool: z.string(),
    risk: z.enum(RiskLevel),
  }),
);

// Eve proxies a specialist's call to the parent channel under a different
// session ID. The authenticated dispatch stays the same across both sessions
// and the subsequent interaction, including when the actor changes.
export function approvalScope(
  sessionId: string,
  attributes: SessionAuthContext["attributes"] | undefined,
): string {
  return (
    z.uuid().safeParse(attributes?.discordDispatchId ?? attributes?.approvalDispatchId).data ??
    sessionId
  );
}

function approvalPolicyKey(scope: string, callId: string): string {
  return `policy:approval:${scope}:${callId}`;
}

export class ApprovalPolicyStore {
  private readonly redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  async putSecondParty(
    scope: string,
    callId: string,
    record: SecondPartyApprovalRecord,
  ): Promise<Result<void, Transient>> {
    return Result.tryPromise({
      try: async () => {
        await this.redis.set(approvalPolicyKey(scope, callId), record, {
          ex: APPROVAL_TTL_SECONDS,
        });
      },
      catch: (cause) =>
        new Transient({ operation: "persist second-party approval policy", detail: String(cause) }),
    });
  }

  async read(
    scope: string,
    callId: string,
  ): Promise<Result<SecondPartyApprovalRecord | undefined, Transient>> {
    return Result.tryPromise({
      try: async () => {
        const value: unknown = await this.redis.get(approvalPolicyKey(scope, callId));
        if (value === null || value === undefined) return undefined;
        const parsed = secondPartyApprovalSchema.safeParse(value);
        if (!parsed.success) {
          throw new Error(`approval policy is malformed: ${z.prettifyError(parsed.error)}`);
        }
        return parsed.data;
      },
      catch: (cause) =>
        new Transient({ operation: "read second-party approval policy", detail: String(cause) }),
    });
  }
}
