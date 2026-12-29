/** @fileoverview A restart can recover the workspace lease but cannot repeat a reserved command. */
import type { Client } from "@libsql/client";
import { z } from "zod";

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
        VALUES (?, ?, ?, ?, 'running', unixepoch(), unixepoch() + 120)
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
