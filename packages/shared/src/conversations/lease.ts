/**
 * @fileoverview Lease durations limit the gap between signs of progress.
 *
 * A long turn keeps its lease by publishing progress. Every renewal or release
 * must match the current holder so a stale process cannot affect a later turn.
 */

import { z } from "zod";

/** Maximum time in milliseconds between renewals. */
export const LeaseDuration = {
  /** Time for a worker to pick up a delivery. */
  Handoff: 30 * 1_000,
  /** Each render renews the active turn. */
  Turn: 30 * 60 * 1_000,
  /** A person can take a day to answer a request. */
  Person: 24 * 60 * 60 * 1_000,
  /** The renderer renews this lease between Discord writes. */
  Paint: 45 * 1_000,
  /** A delivery entering the agent, or an interaction borrowing that slot. */
  Ingress: 15 * 60 * 1_000,
} as const;

/**
 * Keep the record past lease expiry so the sweep can report the timeout.
 * Redis still removes the record if the sweep never runs.
 */
export const RECORD_TTL_MS = 2 * LeaseDuration.Person;

/** Limit the client wait. Discord may still process an aborted request. */
export const DISCORD_WRITE_TIMEOUT_MS = 30_000;

export const leaseSchema = z.strictObject({
  /** Each acquisition gets an opaque token. Compare the whole token. */
  holder: z.string().min(1).max(128),
  expiresAtMs: z.int().positive(),
});

export type Lease = z.output<typeof leaseSchema>;

/** A new holder may acquire the lease at the exact expiry time. */
export function leaseExpired(lease: Lease, now: number): boolean {
  return lease.expiresAtMs <= now;
}

/**
 * Redis scripts check the holder and expiry in the same atomic step as the write.
 * Keep the expiry boundary in sync with `leaseExpired`.
 */
export const LEASE_LUA = `
local function leaseHeld(lease, holder, now)
  if not lease then return false end
  if lease.holder ~= holder then return false end
  return tonumber(lease.expiresAtMs) > tonumber(now)
end

local function leaseAvailable(lease, now)
  if not lease then return true end
  return tonumber(lease.expiresAtMs) <= tonumber(now)
end
`;
