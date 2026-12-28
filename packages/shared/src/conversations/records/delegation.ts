/**
 * A subagent runs in a separate session while its parent waits.
 * The bot uses this record to follow progress on its own connection.
 */

import { z } from "zod";

export const delegationSchema = z.strictObject({
  /** The follower reads the parent stream to locate the child's own progress stream. */
  sessionId: z.string().min(1).max(128),
  /** The name that identifies the specialist in Discord. */
  name: z.string().min(1).max(64),
  /** Distinguish successive calls to the same specialist. */
  callId: z.string().min(1).max(128),
  startedAt: z.iso.datetime(),
});

export type Delegation = z.output<typeof delegationSchema>;

/**
 * Delegations can outlive an OIDC token. Vercel tokens share a fixed expiry across mints.
 * The bot requests a credential for each connection and keeps it out of Redis.
 */
export const DELEGATION_TTL_SECONDS = 24 * 60 * 60;
