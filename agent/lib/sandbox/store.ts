/**
 * @fileoverview Each workspace generation has a revision and an immutable receipt for each workflow effect.
 * Only this adapter holds database credentials. Keep SQL errors and file contents out of tool failures.
 */
import type { Client, InStatement } from "@libsql/client";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import {
  operationLimits,
  operationResultSchema,
  type RecordedOperation,
  type OperationResult,
  type WorkspaceReference,
} from "./operation.ts";
import { limits, snapshotSchema, type Snapshot } from "./snapshot.ts";

// Reserve a full file and receipt budget for each active slot. Never evict an older call to make room.
export const workspaceLimits = { active: 128, scopes: 65_536 };
const rowSchema = z.object({
  scope: z.string().min(1).max(128),
  generation: z.uuid(),
  revision: z.int().nonnegative(),
  commit_id: z.uuid(),
  snapshot: z.string().max(limits.snapshotBytes),
  deleted: z.literal([0, 1]),
  terminal: z.literal([0, 1]),
  receipt_count: z.int().min(0).max(operationLimits.count),
  receipt_bytes: z.int().min(0).max(operationLimits.bytes),
});
type WorkspaceRow = z.output<typeof rowSchema>;
const referenceSchema = rowSchema.pick({ scope: true, generation: true, revision: true });

const receiptSchema = z.object({
  owner: z.string().length(64),
  fingerprint: z.string().length(64),
  result: z.string().max(operationLimits.resultBytes),
});
const storedResult = jsonCodec(operationResultSchema);
const storedSnapshot = jsonCodec(snapshotSchema);

export interface WorkspaceRecord extends WorkspaceReference {
  readonly revision: number;
  readonly commitId: string;
  readonly snapshot: Snapshot;
  readonly receiptCount: number;
  readonly receiptBytes: number;
}

type FailureReason =
  | "stale"
  | "invalid"
  | "missing"
  | "limit"
  | "ambiguous"
  | "conflict"
  | "unavailable";

/** Only a matching receipt can settle a write after a lost response. */
export class WorkspaceFailure extends TaggedError("WorkspaceFailure")<{
  reason: FailureReason;
  message: string;
}> {}

type Outcome<T> = Result<T, WorkspaceFailure>;

function fail(reason: FailureReason, message: string) {
  return Result.err(new WorkspaceFailure({ reason, message }));
}

function stale() {
  return fail(
    "stale",
    "Workspace changed concurrently or was deleted. Reopen it before continuing.",
  );
}

function encode(snapshot: Snapshot): Outcome<string> {
  const valid = snapshotSchema.safeParse(snapshot);
  if (!valid.success) return fail("invalid", "Invalid workspace snapshot");
  const text = JSON.stringify(valid.data);
  if (Buffer.byteLength(text) > limits.snapshotBytes)
    return fail("limit", "Encoded workspace snapshot limit exceeded");
  return Result.ok(text);
}

function decode(row: WorkspaceRow): Outcome<WorkspaceRecord> {
  if (row.deleted || row.terminal) return stale();
  if (Buffer.byteLength(row.snapshot) > limits.snapshotBytes)
    return fail("limit", "Encoded workspace snapshot limit exceeded");
  const value = storedSnapshot.safeParse(row.snapshot);
  if (!value.success) return fail("invalid", "Invalid stored workspace snapshot");
  return Result.ok({
    scope: row.scope,
    generation: row.generation,
    revision: row.revision,
    commitId: row.commit_id,
    snapshot: value.data,
    receiptCount: row.receipt_count,
    receiptBytes: row.receipt_bytes,
  });
}

function unavailable() {
  return new WorkspaceFailure({ reason: "unavailable", message: "Workspace storage unavailable" });
}

/** libSQL serializes the admission check with writes from all other deployments. */
function admission(scope: string, text: string, prior?: WorkspaceRow) {
  const ids = [crypto.randomUUID(), crypto.randomUUID(), text, Date.now()];
  const hasSlot = "(SELECT COUNT(*) FROM agent_workspaces WHERE deleted = 0) < ?";
  if (prior) {
    return {
      sql: `UPDATE agent_workspaces
            SET generation = ?, revision = 0, commit_id = ?, snapshot = ?, updated_at = ?,
                deleted = 0, receipt_count = 0, receipt_bytes = 0
            WHERE scope = ? AND generation = ? AND deleted = 1 AND terminal = 0 AND ${hasSlot}`,
      args: [...ids, scope, prior.generation, workspaceLimits.active],
    };
  }
  return {
    sql: `INSERT INTO agent_workspaces (scope, generation, commit_id, snapshot, updated_at, revision)
          SELECT ?, ?, ?, ?, ?, 0
          WHERE ${hasSlot} AND (SELECT COUNT(*) FROM agent_workspaces) < ?
          ON CONFLICT(scope) DO NOTHING`,
    args: [scope, ...ids, workspaceLimits.active, workspaceLimits.scopes],
  };
}

/** Durable writes use a generation fence and revision check in the same transaction as the receipt. */
export class WorkspaceStore {
  private readonly client: Pick<Client, "execute" | "batch">;

  constructor(client: Pick<Client, "execute" | "batch">) {
    this.client = client;
  }

  private execute(statement: InStatement) {
    return Result.tryPromise({ try: () => this.client.execute(statement), catch: unavailable });
  }

  private write(statements: InStatement[]) {
    return Result.tryPromise({
      try: () => this.client.batch(statements, "write"),
      catch: unavailable,
    });
  }

  private async row(scope: string): Promise<Outcome<WorkspaceRow | undefined>> {
    const query = await this.execute({
      sql: "SELECT * FROM agent_workspaces WHERE scope = ?",
      args: [scope],
    });
    if (Result.isError(query)) return query;
    const first = query.value.rows[0];
    if (!first) return Result.ok(undefined);
    const row = rowSchema.safeParse(first);
    if (!row.success) return fail("invalid", "Invalid workspace record");
    return Result.ok(row.data);
  }

  /** A stale handle can never read a replacement generation. */
  async read(scope: string, generation: string): Promise<Outcome<WorkspaceRecord>> {
    const row = await this.row(scope);
    if (Result.isError(row)) return row;
    if (row.value?.generation !== generation) return stale();
    return decode(row.value);
  }

  /** Pin the generation and revision in a single read without transferring file bytes. */
  async reference(scope: string): Promise<Outcome<z.output<typeof referenceSchema>>> {
    const query = await this.execute({
      sql: `SELECT scope, generation, revision FROM agent_workspaces
            WHERE scope = ? AND deleted = 0 AND terminal = 0`,
      args: [scope],
    });
    if (Result.isError(query)) return query;
    const record = query.value.rows[0];
    if (!record)
      return fail(
        "missing",
        "Workspace unavailable. Reopen the sandbox before attempting this operation.",
      );
    const ref = referenceSchema.safeParse(record);
    if (!ref.success) return fail("invalid", "Invalid workspace reference");
    return Result.ok(ref.data);
  }

  /** Concurrent starts for the same session must see one seed and generation. */
  async open(scope: string, snapshot: Snapshot): Promise<Outcome<WorkspaceRecord>> {
    if (!scope || scope.length > 128) return fail("invalid", "Invalid workspace scope");
    const prior = await this.row(scope);
    if (Result.isError(prior)) return prior;
    if (prior.value?.terminal) return stale();
    if (prior.value && !prior.value.deleted) return decode(prior.value);
    const encoded = encode(snapshot);
    if (Result.isError(encoded)) return encoded;
    const admitted = await this.execute(admission(scope, encoded.value, prior.value));
    // A lost response can still leave a valid generation. Reread before deciding whether to retry.
    const current = await this.row(scope);
    if (Result.isError(current)) return current;
    if (current.value && !current.value.deleted) return decode(current.value);
    if (Result.isError(admitted)) return admitted;
    if (current.value?.terminal || admitted.value.rowsAffected !== 0) return stale();
    return fail(
      "limit",
      "Workspace capacity reached. Retire an inactive session before opening another.",
    );
  }

  /** Only Eve can stage trusted skills and attachments outside workflow receipts. */
  async commit(prior: WorkspaceRecord, snapshot: Snapshot): Promise<Outcome<WorkspaceRecord>> {
    const commitId = crypto.randomUUID();
    const encoded = encode(snapshot);
    if (Result.isError(encoded)) return encoded;
    const changed = await this.execute({
      sql: `UPDATE agent_workspaces
            SET revision = revision + 1, commit_id = ?, snapshot = ?, updated_at = ?
            WHERE scope = ? AND generation = ? AND revision = ? AND deleted = 0`,
      args: [commitId, encoded.value, Date.now(), prior.scope, prior.generation, prior.revision],
    });
    if (Result.isError(changed)) {
      const current = await this.read(prior.scope, prior.generation);
      if (Result.isOk(current) && current.value.commitId === commitId) return current;
      return fail(
        "ambiguous",
        "Workspace commit was not confirmed. Reopen and inspect before retrying.",
      );
    }
    if (changed.value.rowsAffected !== 1) return stale();
    return Result.ok({ ...prior, revision: prior.revision + 1, commitId, snapshot });
  }

  /** Reject a reused call identity before any later mutation can affect its original result. */
  async receipt(
    reference: WorkspaceReference,
    operation: RecordedOperation,
  ): Promise<Outcome<OperationResult | undefined>> {
    const query = await this.execute({
      sql: `SELECT owner, fingerprint, result FROM agent_workspace_operations
            WHERE scope = ? AND generation = ? AND operation_key = ?`,
      args: [reference.scope, reference.generation, operation.key],
    });
    if (Result.isError(query)) return query;
    const first = query.value.rows[0];
    if (!first) return Result.ok(undefined);
    const receipt = receiptSchema.safeParse(first);
    if (!receipt.success) return fail("invalid", "Invalid workspace receipt");
    if (receipt.data.owner !== operation.owner)
      return fail(
        "ambiguous",
        "A different workflow run committed this call. Inspect the workspace before issuing a replacement command.",
      );
    if (receipt.data.fingerprint !== operation.fingerprint)
      return fail("conflict", "Workspace operation identity was reused with a different payload");
    const result = storedResult.safeParse(receipt.data.result);
    if (!result.success) return fail("invalid", "Invalid workspace operation result");
    return Result.ok(result.data);
  }

  /** Only the writer that changed the revision can insert a receipt for that commit. */
  async commitOperation(
    prior: WorkspaceRecord,
    snapshot: Snapshot,
    operation: RecordedOperation,
    output: OperationResult,
  ): Promise<Outcome<OperationResult>> {
    const encoded = encode(snapshot);
    if (Result.isError(encoded)) return encoded;
    const valid = operationResultSchema.safeParse(output);
    if (!valid.success) return fail("invalid", "Invalid workspace operation result");
    const result = JSON.stringify(valid.data);
    const bytes = Buffer.byteLength(result);
    if (bytes > operationLimits.resultBytes)
      return fail("limit", "Workspace operation result limit exceeded");
    const commitId = crypto.randomUUID();
    const now = Date.now();
    const key = [prior.scope, prior.generation];
    const committed = await this.write([
      {
        sql: `UPDATE agent_workspaces
              SET revision = revision + 1, commit_id = ?, snapshot = ?, updated_at = ?,
                  receipt_count = receipt_count + 1, receipt_bytes = receipt_bytes + ?
              WHERE scope = ? AND generation = ? AND revision = ? AND deleted = 0
                AND receipt_count < ? AND receipt_bytes + ? <= ?
                AND NOT EXISTS (SELECT 1 FROM agent_workspace_operations
                                WHERE scope = ? AND generation = ? AND operation_key = ?)`,
        args: [
          commitId,
          encoded.value,
          now,
          bytes,
          ...key,
          prior.revision,
          operationLimits.count,
          bytes,
          operationLimits.bytes,
          ...key,
          operation.key,
        ],
      },
      {
        sql: `INSERT INTO agent_workspace_operations
                (scope, generation, operation_key, owner, fingerprint, result, created_at)
              SELECT scope, generation, ?, ?, ?, ?, ? FROM agent_workspaces
              WHERE scope = ? AND generation = ? AND commit_id = ? AND deleted = 0`,
        args: [
          operation.key,
          operation.owner,
          operation.fingerprint,
          result,
          now,
          ...key,
          commitId,
        ],
      },
    ]);
    if (Result.isOk(committed) && committed.value[1]?.rowsAffected === 1)
      return Result.ok(valid.data);

    // Reconcile with the immutable receipt even if a later writer already changed the snapshot.
    const receipt = await this.receipt(prior, operation);
    if (Result.isOk(receipt) && receipt.value !== undefined) return Result.ok(receipt.value);
    if (Result.isError(receipt) && receipt.error.reason !== "unavailable") return receipt;
    if (Result.isError(committed) || Result.isError(receipt))
      return fail(
        "ambiguous",
        "Workspace operation commit was not confirmed. Retry only the same workflow operation.",
      );
    const current = await this.read(prior.scope, prior.generation);
    if (Result.isError(current)) return current;
    if (
      current.value.receiptCount >= operationLimits.count ||
      current.value.receiptBytes + bytes > operationLimits.bytes
    )
      return fail(
        "limit",
        "Workspace operation receipt limit reached. Retire the workspace before making new changes.",
      );
    return stale();
  }

  /** Terminal cleanup blocks late starts. An explicit delete still allows a fresh generation. */
  async delete(
    scope: string,
    generation: string | undefined,
    terminal = false,
  ): Promise<Outcome<void>> {
    const current = await this.row(scope);
    if (Result.isError(current)) return current;
    const prior = current.value;
    if (!prior || (generation !== undefined && generation !== prior.generation))
      return Result.ok(undefined);
    if (prior.terminal || (prior.deleted && !terminal)) return Result.ok(undefined);
    const commitId = crypto.randomUUID();
    const key = [scope, prior.generation];
    const deleted = await this.write([
      {
        sql: `UPDATE agent_workspaces
              SET revision = revision + 1, commit_id = ?, snapshot = '{}', updated_at = ?,
                  deleted = 1, terminal = ?, receipt_count = 0, receipt_bytes = 0
              WHERE scope = ? AND generation = ? AND revision = ? AND terminal = 0`,
        args: [commitId, Date.now(), Number(terminal), ...key, prior.revision],
      },
      {
        sql: `DELETE FROM agent_workspace_operations
              WHERE scope = ? AND generation = ?
                AND EXISTS (SELECT 1 FROM agent_workspaces WHERE scope = ? AND generation = ?
                            AND commit_id = ? AND deleted = 1)`,
        args: [...key, ...key, commitId],
      },
    ]);
    if (Result.isOk(deleted) && deleted.value[0]?.rowsAffected === 1) return Result.ok(undefined);
    const after = await this.row(scope);
    if (Result.isError(after)) return after;
    const row = after.value;
    if (!row || row.generation !== prior.generation || row.terminal || (row.deleted && !terminal))
      return Result.ok(undefined);
    if (Result.isError(deleted)) return deleted;
    return stale();
  }
}

/** Validate stored data even when an interrupted deployment wrote an older schema. */
function jsonCodec<S extends z.ZodType>(schema: S) {
  return z.preprocess((text, ctx) => {
    const input = z.string().safeParse(text);
    if (input.success) {
      const parsed = Result.try((): unknown => JSON.parse(input.data));
      if (Result.isOk(parsed)) return parsed.value;
    }
    ctx.addIssue({ code: "custom", message: "Invalid JSON text" });
    return z.NEVER;
  }, schema);
}
