/** @fileoverview A restart can recover the workspace lease but cannot repeat a reserved command. */

import type { Client } from "@libsql/client";
import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "./failure.ts";
import type { NativeTarget } from "./native-provider.ts";

export interface NativeOperation {
  key: string;
  fingerprint: string;
  workspace: string;
  effect: string;
}

const receipt = z.object({
  fingerprint: z.string(),
  state: z.enum(["running", "completed", "denied", "unavailable", "unknown"]),
  exit_code: z.int().nullable(),
});

/** A lost create acknowledgement can permit a resume, but never another create. */
export async function bindComputer(db: Client, operation: NativeOperation, target: NativeTarget) {
  const { workspace, key, fingerprint } = operation;
  const invalid = () =>
    Result.err(
      new InvalidInput({
        subject: "organizer workspace",
        issues: ["Cannot verify the active computer and its audience."],
      }),
    );
  if (workspace !== "organizer:" + target.name) return invalid();
  const generation = crypto.randomUUID();
  const [created, stored] = await db.batch(
    [
      {
        sql: `INSERT INTO native_computers (workspace, audience, generation)
          SELECT ?, ?, ? WHERE NOT EXISTS (
            SELECT 1 FROM native_operations WHERE workspace = ? AND operation_key <> ?
              AND state <> 'denied'
          ) AND EXISTS (
            SELECT 1 FROM native_operations WHERE workspace = ? AND operation_key = ?
              AND fingerprint = ? AND state = 'running' AND expires_at > unixepoch()
          ) ON CONFLICT DO NOTHING`,
        args: [workspace, target.audience, generation, workspace, key, workspace, key, fingerprint],
      },
      {
        sql: `SELECT c.generation FROM native_computers c JOIN native_operations o USING(workspace)
          WHERE c.workspace = ? AND c.audience = ? AND c.retired_at IS NULL
          AND o.operation_key = ? AND o.fingerprint = ?
          AND o.state = 'running' AND o.expires_at > unixepoch()`,
        args: [workspace, target.audience, key, fingerprint],
      },
    ],
    "write",
  );
  const id = z.uuid().safeParse(stored?.rows[0]?.generation).data;
  if (!id) return invalid();
  return Result.ok({
    ...target,
    generation: id,
    create: created?.rowsAffected === 1 && generation === id,
  });
}

/** Operators retire an idle generation without deleting its snapshots or reusing its name. */
export async function retireComputer(db: Client, target: NativeTarget & { generation: string }) {
  const changed = await db.execute({
    sql: `UPDATE native_computers SET retired_at = unixepoch()
      WHERE workspace = ? AND audience = ? AND generation = ? AND retired_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM native_operations o WHERE o.workspace = native_computers.workspace
        AND o.state = 'running' AND o.expires_at > unixepoch())`,
    args: ["organizer:" + target.name, target.audience, target.generation],
  });
  return changed.rowsAffected === 1;
}

const resolution = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed"), exitCode: z.int() }),
  z.strictObject({ status: z.literal("absent") }),
]);

/** Only a trusted operator who inspected provider evidence can resolve an uncertain receipt. */
export async function reconcileNative(
  db: Client,
  operation: NativeOperation,
  input: z.output<typeof resolution>,
  evidenceDigest: string,
) {
  const result = resolution.safeParse(input).data;
  if (!result || !/^[a-f0-9]{64}$/u.test(evidenceDigest)) return false;
  const { key, fingerprint, effect, workspace } = operation;
  const changed = await db.execute({
    sql: `UPDATE native_operations SET state = ?, exit_code = CASE WHEN ? = 'completed' THEN ? END,
        reconciliation = ?
      WHERE operation_key = ? AND fingerprint = ? AND effect_key = ? AND workspace = ?
        AND (state = 'unknown' OR (state = 'running' AND expires_at <= unixepoch()))`,
    args: [
      result.status === "completed" ? "completed" : "unavailable",
      result.status,
      result.status === "completed" ? result.exitCode : 0,
      evidenceDigest,
      key,
      fingerprint,
      effect,
      workspace,
    ],
  });
  return changed.rowsAffected === 1;
}

/** The lock lasts longer than startup, the remote session and the separate cleanup deadline. */
export async function reserveNative(db: Client, operation: NativeOperation) {
  const { key, fingerprint, workspace, effect } = operation;
  const [, inserted, existing, unresolved] = await db.batch(
    [
      `UPDATE native_operations SET state = 'unknown'
        WHERE state = 'running' AND expires_at <= unixepoch()`,
      {
        sql: `INSERT INTO native_operations
        (operation_key, fingerprint, effect_key, workspace, state, created_at, expires_at)
        VALUES (?, ?, ?, ?, 'running', unixepoch(), unixepoch() + 600)
        ON CONFLICT DO NOTHING`,
        args: [key, fingerprint, effect, workspace],
      },
      {
        sql: "SELECT fingerprint, state, exit_code FROM native_operations WHERE operation_key = ?",
        args: [key],
      },
      {
        sql: "SELECT 1 FROM native_operations WHERE effect_key = ? AND state = 'unknown'",
        args: [effect],
      },
    ],
    "write",
  );
  if (inserted?.rowsAffected === 1) return { status: "reserved" } as const;
  const prior = receipt.safeParse(existing?.rows[0]).data;
  if (!prior) return { status: unresolved?.rows.length ? "unknown" : "busy" } as const;
  if (prior.fingerprint !== fingerprint) return { status: "denied" } as const;
  if (prior.state === "completed") {
    const code = z.int().safeParse(prior.exit_code);
    if (!code.success) return { status: "unknown" } as const;
    return { status: "recorded", exitCode: code.data } as const;
  }
  return { status: prior.state === "running" ? "unknown" : prior.state } as const;
}

/** A timed-out worker must not publish a result after another caller resumes the computer. */
export async function settleNative(
  db: Client,
  operation: NativeOperation,
  result:
    | { status: "unknown" | "unavailable" | "denied" }
    | { status: "completed"; exitCode: number },
) {
  const code = result.status === "completed" ? result.exitCode : 0;
  const update = await db.execute({
    sql: `UPDATE native_operations SET state = ?, exit_code = CASE WHEN ? = 'completed' THEN ? END
      WHERE operation_key = ? AND fingerprint = ? AND state = 'running' AND expires_at > unixepoch()`,
    args: [result.status, result.status, code, operation.key, operation.fingerprint],
  });
  return update.rowsAffected === 1;
}
