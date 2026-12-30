/** @fileoverview One durable occurrence per bot. Only pre-dispatch claims can change hands. */

import type { Client, Row } from "@libsql/client";
import { z } from "zod";

import { discordId } from "./policy.ts";
import { occurrence, type Occurrence } from "./routines.ts";

const phaseSchema = z.enum([
  "scheduled",
  "eligible",
  "claimed",
  "investigating",
  "prepared",
  "submitted",
  "completed",
  "skipped",
  "cancelled",
  "expired",
  "failed",
  "unknown",
]);
export type RoutinePhase = z.output<typeof phaseSchema>;
const claimSchema = occurrence.safeExtend({ token: z.uuid() });
const recordSchema = occurrence.safeExtend({ phase: phaseSchema, reason: z.string().optional() });
export type Claim = z.output<typeof claimSchema>;
export type RoutineRecord = z.output<typeof recordSchema>;

/** Submission and the last permission check must finish under the same lease. */
export const routineLeaseMs = 60_000;
const claimable = `phase IN ('eligible','claimed','investigating','prepared')
  AND (phase = 'eligible' OR lease_until <= ?)`;
const pending = ["claimed", "investigating", "prepared"] as const;
const prior = {
  scheduled: [],
  eligible: [],
  claimed: [],
  expired: [],
  investigating: ["claimed"],
  prepared: ["investigating"],
  submitted: ["prepared"],
  completed: ["submitted"],
  unknown: ["submitted"],
  skipped: pending,
  cancelled: [...pending, "submitted"],
  failed: pending,
} satisfies Record<RoutinePhase, readonly RoutinePhase[]>;

// Bind the whole request so an old worker cannot reuse a claim after a policy change.
const matching = `bot_id = ? AND occurrence_id = ? AND routine_id = ? AND scheduled_at = ?
  AND destination_id = ? AND policy_revision = ? AND policy_hash = ? AND expires_at = ?
  AND source_id IS NULLIF(?, '') AND speaker_id IS NULLIF(?, '')`;

function fields(bot: string, job: Occurrence) {
  return [
    bot,
    job.occurrenceId,
    job.routineId,
    job.scheduledAt,
    job.destinationId,
    job.policyRevision,
    job.policyHash,
    job.expiresAt,
    job.sourceId ?? "",
    job.speakerId ?? "",
  ];
}

function coordinates(row: Row | undefined) {
  return {
    occurrenceId: row?.occurrence_id,
    routineId: row?.routine_id,
    scheduledAt: row?.scheduled_at,
    destinationId: row?.destination_id,
    policyRevision: row?.policy_revision,
    policyHash: row?.policy_hash,
    expiresAt: row?.expires_at,
    sourceId: row?.source_id ?? undefined,
    speakerId: row?.speaker_id ?? undefined,
  };
}

/** SQL commits fence overlapping daemons even if the previous daemon still holds a task in memory. */
export class RoutineStore {
  readonly #db: Client;
  readonly #bot: string;

  constructor(db: Client, botId: string) {
    this.#db = db;
    this.#bot = botId;
  }

  /** Coalesce bursts of event updates. A missed webhook gets a fresh check within five minutes. */
  async providerCheck(destinationId: string, now: number, notified: boolean) {
    if (!discordId.safeParse(destinationId).success) return false;
    const result = await this.#db.execute({
      sql: `INSERT INTO routine_provider_checks (bot_id, destination_id, checked_at)
        VALUES (?, ?, ?)
        ON CONFLICT(bot_id, destination_id) DO UPDATE SET checked_at = excluded.checked_at
        WHERE checked_at <= ?`,
      args: [this.#bot, destinationId, now, now - (notified ? 20_000 : 300_000)],
    });
    return result.rowsAffected === 1;
  }

  /** An occurrence that already exists keeps its original policy and deadline. */
  async schedule(job: Occurrence) {
    const parsed = occurrence.safeParse(job);
    if (!parsed.success || job.expiresAt <= job.scheduledAt) return false;
    const result = await this.#db.execute({
      sql: `INSERT INTO routine_occurrences (bot_id, occurrence_id, routine_id, scheduled_at,
              destination_id, policy_revision, policy_hash, expires_at, source_id, speaker_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''))
            ON CONFLICT(bot_id, occurrence_id) DO NOTHING`,
      args: fields(this.#bot, parsed.data),
    });
    return result.rowsAffected === 1;
  }

  /** A missing receipt after submission leaves the delivery uncertain. */
  async due(now: number, limit = 10): Promise<Occurrence[]> {
    const results = await this.#db.batch(
      [
        {
          sql: `UPDATE routine_occurrences SET phase = 'unknown', reason = 'acknowledgement lost',
                claim_token = NULL, lease_until = NULL
              WHERE bot_id = ? AND phase = 'submitted' AND lease_until <= ?`,
          args: [this.#bot, now],
        },
        {
          sql: `UPDATE routine_occurrences SET phase = 'expired', reason = 'deadline passed',
                claim_token = NULL, lease_until = NULL
              WHERE bot_id = ? AND phase IN ('scheduled','eligible','claimed','investigating','prepared')
                AND expires_at <= ?`,
          args: [this.#bot, now],
        },
        {
          sql: `UPDATE routine_occurrences SET phase = 'eligible'
              WHERE bot_id = ? AND phase = 'scheduled' AND scheduled_at <= ?`,
          args: [this.#bot, now],
        },
        {
          sql: `SELECT * FROM routine_occurrences WHERE bot_id = ? AND ${claimable}
              AND scheduled_at <= ? ORDER BY scheduled_at, occurrence_id LIMIT MAX(0, MIN(?, 100))`,
          args: [this.#bot, now, now, limit],
        },
      ],
      "write",
    );
    const jobs: Occurrence[] = [];
    for (const entry of results.at(-1)?.rows ?? []) {
      const parsed = occurrence.safeParse(coordinates(entry));
      if (parsed.success) jobs.push(parsed.data);
    }
    return jobs;
  }

  /** A lease replacement fences the interrupted worker before a new investigation begins. */
  async claim(job: Occurrence, now: number): Promise<Claim | undefined> {
    const token = crypto.randomUUID();
    const result = await this.#db.execute({
      sql: `UPDATE routine_occurrences SET phase = 'claimed', claim_token = ?, lease_until = ?
            WHERE ${matching} AND ${claimable} AND scheduled_at <= ? AND expires_at > ?
            RETURNING *`,
      args: [token, now + routineLeaseMs, ...fields(this.#bot, job), now, now, now],
    });
    const stored = result.rows[0];
    return claimSchema.safeParse({ ...coordinates(stored), token: stored?.claim_token }).data;
  }

  /** Commit submission before calling Discord. Completion requires its acknowledged message ID. */
  async advance(claim: Claim, next: RoutinePhase, now: number, reason?: string) {
    const allowed = prior[next];
    if (!allowed.length || (next === "completed" && !discordId.safeParse(reason).success))
      return false;
    const active = ["investigating", "prepared", "submitted"].includes(next);
    const result = await this.#db.execute({
      sql: `UPDATE routine_occurrences SET phase = ?, reason = NULLIF(?, ''),
              claim_token = NULLIF(?, ''), lease_until = NULLIF(?, 0)
            WHERE ${matching} AND claim_token = ? AND lease_until > ?
              AND (phase = 'submitted' OR expires_at > ?) AND scheduled_at <= ?
              AND phase IN (${allowed.map(() => "?").join(",")})`,
      args: [
        next,
        reason ?? "",
        active ? claim.token : "",
        active ? now + routineLeaseMs : 0,
        ...fields(this.#bot, claim),
        claim.token,
        now,
        now,
        now,
        ...allowed,
      ],
    });
    return result.rowsAffected === 1;
  }

  /** Status reads never release a live claim token. */
  async read(occurrenceId: string): Promise<RoutineRecord | undefined> {
    const result = await this.#db.execute({
      sql: "SELECT * FROM routine_occurrences WHERE bot_id = ? AND occurrence_id = ?",
      args: [this.#bot, occurrenceId],
    });
    const row = result.rows[0];
    return recordSchema.safeParse({
      ...coordinates(row),
      phase: row?.phase,
      reason: row?.reason ?? undefined,
    }).data;
  }
}
