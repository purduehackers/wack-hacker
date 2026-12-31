/** @fileoverview The database fences dispatch across workers. A provider receipt settles the effect. */

import type { Client, InStatement } from "@libsql/client";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import {
  action,
  actionId,
  approvalLifetimeMs,
  matches,
  mayDecide,
  request,
  settlement,
  type ActionRecord,
  type ActionRequest,
  type ActionRule,
  type Call,
  type Recheck,
} from "./approvals.ts";
import { database } from "./database.ts";

export { actionId, type ActionRecord, type ActionRequest, type ActionRule } from "./approvals.ts";

/** Let the Discord request timeout and the previous gateway lease elapse before inspecting a claim. */
export const staleDiscordClaimMs = 60_000;

type Resolution = z.output<typeof settlement>;
type Provider = (idempotencyKey: string) => Promise<Resolution | { status: "unknown" }>;
type Failure = "invalid" | "missing" | "conflict" | "forbidden" | "unavailable" | "ambiguous";
type Outcome = Result<ActionRecord, ActionFailure>;
type Proposal = z.output<typeof request>;

/** Never include SQL or provider responses in tool failures. */
export class ActionFailure extends TaggedError("ActionFailure")<{
  reason: Failure;
  message: string;
}> {}

function fail(reason: Failure) {
  return Result.err(new ActionFailure({ reason, message: "Action " + reason }));
}

const columns = `id, session_id AS sessionId, turn_id AS turnId, call_id AS callId,
  interaction_id AS interactionId, principal_id AS principalId, destination, provider, tool,
  argument_hash AS argumentHash, fingerprint, revision, expires_at AS expiresAt, risk, status,
  approver_id AS approverId, provider_receipt AS providerReceipt,
  created_at AS createdAt, updated_at AS updatedAt`;

const registered: readonly ActionRule[] = [
  { provider: "integration", tool: "integrations", risk: "write" },
  { provider: "integration", tool: "integrations", risk: "communication" },
  { provider: "integration", tool: "integrations", risk: "high-impact" },
  { provider: "memory", tool: "review_memory", risk: "write" },
  { provider: "reminders", tool: "reminder", risk: "communication" },
  { provider: "discord", tool: "organizer_action", risk: "communication" },
  { provider: "discord", tool: "organizer_action", risk: "write" },
  { provider: "discord", tool: "organizer_action", risk: "high-impact" },
];
const granted = z.literal(true);

async function current(check: Recheck, actor: string) {
  const response = await Result.tryPromise(() => check(actor));
  return Result.isOk(response) && granted.safeParse(response.value).success;
}

/** Resending a decision to Eve after a lost acknowledgement requires the exact original choice. */
function decision(outcome: Outcome, actorId: string, approve: boolean): Outcome {
  if (Result.isError(outcome)) return outcome;
  const { status, approverId } = outcome.value;
  if (status === "authorized" || status === "denied")
    return approverId === actorId && approve === (status === "authorized")
      ? outcome
      : fail("conflict");
  return outcome;
}

/** Store policy-authorized edits and reviewed actions under the same dispatch fence. */
export class ActionStore {
  private readonly client: Pick<Client, "execute">;
  private readonly now: () => number;
  private readonly rules: readonly ActionRule[];

  constructor(client: Pick<Client, "execute">, now = Date.now, rules = registered) {
    this.client = client;
    this.now = now;
    this.rules = rules;
  }

  private allows(input: ActionRule) {
    return this.rules.some(
      (entry) =>
        entry.provider === input.provider && entry.tool === input.tool && entry.risk === input.risk,
    );
  }

  private async sql(query: InStatement) {
    return Result.tryPromise({
      try: () => this.client.execute(query),
      catch: () =>
        new ActionFailure({ reason: "unavailable", message: "Action storage unavailable" }),
    });
  }

  /** The original call identity survives a worker restart. */
  async read(key: Call | string): Promise<Outcome> {
    const id = key instanceof Object ? actionId(key) : key;
    const result = await this.sql({
      sql: "SELECT " + columns + " FROM action_records WHERE id = ?",
      args: [id],
    });
    if (Result.isError(result)) return result;
    const proposal = result.value.rows[0];
    if (!proposal) return fail("missing");
    const record = action.safeParse(proposal);
    if (!record.success || !matches(record.data)) return fail("invalid");
    return Result.ok(record.data);
  }

  /** A changed payload cannot inherit the first decision, even if the original task resumes. */
  private async bound(input: Proposal): Promise<Outcome> {
    const stored = await this.read(input.id);
    if (Result.isError(stored)) return stored;
    const record = stored.value;
    if (record.fingerprint !== input.fingerprint) {
      const revoked = await this.invalidate(input.id);
      return Result.isError(revoked) ? revoked : fail("conflict");
    }
    if (record.status !== "pending" && record.status !== "authorized") return stored;
    if (record.expiresAt <= this.now()) return this.expire(record.id);
    if (!this.allows(record)) return this.invalidate(record.id);
    return stored;
  }

  /** Reserve a single interaction. Repeated projections cannot extend the original lifetime. */
  async propose(input: ActionRequest, check: Recheck): Promise<Outcome> {
    return this.record(input, check, false);
  }

  /** A policy edit uses the requester's authority without creating a Discord interaction. */
  async edit(input: ActionRequest, check: Recheck): Promise<Outcome> {
    if (
      input.provider !== "integration" ||
      input.risk !== "write" ||
      input.interactionId !== "policy:" + actionId(input)
    )
      return fail("invalid");
    return this.record(input, check, true);
  }

  private async record(input: ActionRequest, check: Recheck, direct: boolean): Promise<Outcome> {
    const parsed = request.safeParse(input);
    if (!parsed.success || parsed.data.expiresAt > this.now() + approvalLifetimeMs)
      return fail("invalid");
    const proposal = parsed.data;
    const allowed = this.allows(proposal) && (await current(check, proposal.principalId));
    const now = this.now();
    const written = await this.sql({
      sql: `INSERT INTO action_records (
        id, session_id, turn_id, call_id, interaction_id, principal_id, destination, provider, tool,
        argument_hash, fingerprint, revision, expires_at, risk, status, approver_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULLIF(?, ''), ?, ?) ON CONFLICT DO NOTHING`,
      args: [
        proposal.id,
        proposal.sessionId,
        proposal.turnId,
        proposal.callId,
        proposal.interactionId,
        proposal.principalId,
        proposal.destination,
        proposal.provider,
        proposal.tool,
        proposal.argumentHash,
        proposal.fingerprint,
        proposal.revision,
        proposal.expiresAt,
        proposal.risk,
        allowed ? (direct ? "authorized" : "pending") : "denied",
        direct && allowed ? proposal.principalId : "",
        now,
        now,
      ],
    });
    if (Result.isError(written)) return written;
    const existing = await this.bound(proposal);
    if (Result.isOk(existing) && !allowed && existing.value.status !== "denied")
      return this.invalidate(proposal.id);
    return existing;
  }

  /** Reject unrelated actors before a failed permission check can retire a valid proposal. */
  async decide(
    input: ActionRequest,
    actorId: string,
    approve: boolean,
    check: Recheck,
  ): Promise<Outcome> {
    const parsed = request.safeParse(input);
    if (!parsed.success || !z.boolean().safeParse(approve).success) return fail("invalid");
    return this.decideBound(parsed.data, actorId, approve, check);
  }

  /** A reviewer can decline the original card even if the provider can no longer load its draft. */
  async decline(record: ActionRecord, actorId: string, check: Recheck): Promise<Outcome> {
    if (!matches(record)) return fail("invalid");
    return this.decideBound(record, actorId, false, check);
  }

  private async decideBound(
    proposal: Proposal,
    actorId: string,
    approve: boolean,
    check: Recheck,
  ): Promise<Outcome> {
    if (!mayDecide(proposal, actorId)) return fail("forbidden");
    const existing = await this.bound(proposal);
    if (Result.isError(existing)) return existing;
    if (existing.value.status !== "pending" && existing.value.status !== "authorized")
      return decision(existing, actorId, approve);
    if (actorId !== proposal.principalId && !(await current(check, actorId)))
      return fail("forbidden");
    if (!(await current(check, proposal.principalId))) return this.invalidate(proposal.id);
    const now = this.now();
    if (proposal.expiresAt <= now) return this.expire(proposal.id);
    const changed = await this.sql({
      sql: `UPDATE action_records SET status = ?, approver_id = ?, updated_at = ?
        WHERE id = ? AND fingerprint = ? AND status = 'pending' AND expires_at > ?`,
      args: [
        approve ? "authorized" : "denied",
        actorId,
        now,
        proposal.id,
        proposal.fingerprint,
        now,
      ],
    });
    if (Result.isError(changed)) return changed;
    return decision(await this.bound(proposal), actorId, approve);
  }

  /** Only a successful compare-and-set authorizes a send. A read of 'executing' never does. */
  async claim(input: ActionRequest, check: Recheck): Promise<Outcome | { reserved: string }> {
    const parsed = request.safeParse(input);
    if (!parsed.success) return fail("invalid");
    const proposal = parsed.data;
    const prior = await this.bound(proposal);
    if (Result.isError(prior) || prior.value.status !== "authorized") return prior;
    const { approverId } = prior.value;
    if (
      !approverId ||
      !mayDecide(proposal, approverId) ||
      !(await current(check, proposal.principalId)) ||
      (approverId !== proposal.principalId && !(await current(check, approverId)))
    )
      return this.invalidate(proposal.id);
    const now = this.now();
    if (now >= proposal.expiresAt) return this.expire(proposal.id);
    const claim = await this.sql({
      sql: `UPDATE action_records SET status = 'executing', updated_at = ?
        WHERE id = ? AND fingerprint = ? AND status = 'authorized' AND approver_id = ? AND expires_at > ?
          AND NOT EXISTS (SELECT 1 FROM action_records blocked
            WHERE blocked.provider = ? AND blocked.tool = ? AND blocked.destination = ?
            AND blocked.argument_hash = ? AND blocked.status IN ('executing','unknown'))`,
      args: [
        now,
        proposal.id,
        proposal.fingerprint,
        approverId,
        now,
        proposal.provider,
        proposal.tool,
        proposal.destination,
        proposal.argumentHash,
      ],
    });
    if (Result.isError(claim)) return claim;
    if (claim.value.rowsAffected !== 1) {
      const value = await this.read(proposal.id);
      if (Result.isError(value) || value.value.status !== "authorized") return value;
      // A conflicting operation already owns the arguments. A future poll cannot retry this call.
      return this.invalidate(proposal.id);
    }
    if (
      this.now() >= proposal.expiresAt ||
      request.safeParse(input).data?.fingerprint !== proposal.fingerprint
    )
      return this.settle(proposal.id, "executing", { status: "failed" });
    return { reserved: proposal.id };
  }

  async dispatch(input: ActionRequest, check: Recheck, provider: Provider): Promise<Outcome> {
    const claim = await this.claim(input, check);
    if (!("reserved" in claim)) return claim;
    const response = await Result.tryPromise(() => provider(claim.reserved));
    const confirmed = Result.isOk(response) ? settlement.safeParse(response.value).data : undefined;
    return this.settle(claim.reserved, "executing", confirmed);
  }

  /** Only a previously claimed MCP call may record a provider result. */
  async finishConnection(call: Call, outcome: unknown) {
    return this.settle(actionId(call), "executing", settlement.safeParse(outcome).data);
  }

  /** Terminal receipts are immutable. Unconfirmed writes require a provider lookup. */
  private async settle(
    id: string,
    from: "executing" | "unknown",
    result?: Resolution,
  ): Promise<Outcome> {
    const written = await this.sql({
      sql: `UPDATE action_records SET status = ?, provider_receipt = NULLIF(?, ''), updated_at = ?
        WHERE id = ? AND status = ?`,
      args: [
        result?.status ?? "unknown",
        result?.status === "confirmed" ? result.providerReceipt : "",
        this.now(),
        id,
        from,
      ],
    });
    const stored = await this.read(id);
    if (Result.isError(stored)) return fail("ambiguous");
    if (from === "executing" && Result.isError(written) && stored.value.status === "executing") {
      if (result) return this.settle(id, "executing");
      return fail("ambiguous");
    }
    return stored;
  }

  /** This path takes a definitive result from the provider, never a model's interpretation. */
  async reconcile(id: string, result: Resolution): Promise<Outcome> {
    const resolved = settlement.safeParse(result);
    if (!resolved.success) return fail("invalid");
    return this.settle(id, "unknown", resolved.data);
  }

  /** A replacement gateway may only inspect a stale claim. It never acquires authority to resend. */
  async quarantineDiscord(id: string): Promise<Outcome> {
    const now = this.now();
    const changed = await this.sql({
      sql: `UPDATE action_records SET status = 'unknown', updated_at = ?
        WHERE id = ? AND provider = 'discord' AND tool = 'organizer_action'
          AND status = 'executing' AND updated_at <= ?`,
      args: [now, id, now - staleDiscordClaimMs],
    });
    if (Result.isError(changed)) return changed;
    return this.read(id);
  }

  /** A stop or supersession must not erase evidence of a possible in-flight effect. */
  async invalidate(id: string): Promise<Outcome> {
    const changed = await this.sql({
      sql: `UPDATE action_records SET status = 'invalidated', updated_at = ?
        WHERE id = ? AND status IN ('pending','authorized')`,
      args: [this.now(), id],
    });
    if (Result.isError(changed)) return changed;
    return this.read(id);
  }

  /** A stop can race the interval between session.respond() and tool dispatch. */
  async invalidateTurn(sessionId: string, turnId: string): Promise<Result<number, ActionFailure>> {
    const changed = await this.sql({
      sql: `UPDATE action_records SET status = 'invalidated', updated_at = ?
        WHERE session_id = ? AND turn_id = ? AND status IN ('pending','authorized')`,
      args: [this.now(), sessionId, turnId],
    });
    if (Result.isError(changed)) return changed;
    return Result.ok(changed.value.rowsAffected);
  }

  private async expire(id: string): Promise<Outcome> {
    const changed = await this.expireBefore(this.now(), id);
    if (Result.isError(changed)) return changed;
    return this.read(id);
  }

  private expireBefore(now: number, id?: string) {
    return this.sql({
      sql:
        `UPDATE action_records SET updated_at = ?,
        status = CASE status WHEN 'pending' THEN 'expired' ELSE 'invalidated' END
        WHERE status IN ('pending','authorized') AND expires_at <= ?` + (id ? " AND id = ?" : ""),
      args: id ? [now, now, id] : [now, now],
    });
  }

  /** Quarantine abandoned dispatches. A crash after the claim is indistinguishable from a lost reply. */
  async recover({ memory = false } = {}): Promise<Result<number, ActionFailure>> {
    const now = this.now();
    const expired = await this.expireBefore(now);
    if (Result.isError(expired)) return expired;
    const abandoned = await this.sql({
      sql: `UPDATE action_records SET status = 'unknown', updated_at = ?
        WHERE status = 'executing' AND updated_at <= ?`,
      args: [now, now - approvalLifetimeMs],
    });
    if (Result.isError(abandoned)) return abandoned;
    const changed = expired.value.rowsAffected + abandoned.value.rowsAffected;
    if (!memory) return Result.ok(changed);
    // A committed memory review can outlive the worker before it publishes the action receipt.
    const receipts = await this.sql({
      sql: `UPDATE action_records SET status = 'confirmed', provider_receipt = id, updated_at = ?
        WHERE status = 'unknown' AND provider = 'memory' AND tool = 'review_memory'
          AND EXISTS (SELECT 1 FROM memory_reviews r JOIN memories m ON m.id = r.memory_id
            WHERE r.action_id = action_records.id AND r.decision IN ('approve','dispute','resolve','revoke') AND r.revision = action_records.revision
              AND r.reviewer_id = action_records.approver_id AND m.thread_id = action_records.destination)`,
      args: [now],
    });
    if (Result.isError(receipts)) return receipts;
    return Result.ok(changed + receipts.value.rowsAffected);
  }
}

/** Missing Turso configuration disables effects without blocking ordinary chat. */
export function actionStore() {
  const client = database();
  return client && new ActionStore(client);
}
