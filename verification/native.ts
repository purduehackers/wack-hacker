/** @fileoverview Replay the real SQL writer lock, generation binding, receipts and crash recovery. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { createClient } from "@libsql/client";

import { reserveNative, settleNative, bindComputer } from "../agent/lib/sandbox/native-store.ts";

export const coverage = ["completed", "unknown", "unavailable", "denied"] as const;
export const requiredSteps = [
  "Reserve Dispatch Snapshot",
  "Reserve Dispatch Lose",
  "Reserve Decline",
  "Reserve Revoke Decline",
];
export const witnesses = {
  lock: "Reserve Contend",
  role: "Reserve Revoke Dispatch",
  binding: "Reserve Dispatch",
  snapshot: "Reserve Dispatch Lose",
  replay: "Retry",
};

/** A crash leaves no live writer after expiry, but a second call still cannot repeat the command. */
export async function paths() {
  const db = createClient({ url: "file::memory:" });
  const target = { name: "shared", audience: "100000000000000001" };
  const traces = [];
  try {
    for (const file of ["0006_native", "0007_native_lifecycle"])
      await db.executeMultiple(
        await Bun.file(join(import.meta.dir, "../migrations", file + ".sql")).text(),
      );
    for (const [index, outcome] of coverage.entries()) {
      const key = String(index).repeat(64);
      const job = { workspace: "organizer:shared", key, fingerprint: key, effect: key };
      const competing = { ...job, key: "a".repeat(64), effect: "a".repeat(64) };
      const same = outcome !== "unavailable";
      const path: {
        state: { phase: string; same?: boolean; member?: boolean; runs?: number };
        action?: string;
      }[] = [{ state: { phase: "idle", same } }];
      assert.equal((await reserveNative(db, job)).status, "reserved");
      assert.equal((await reserveNative(db, competing)).status, "busy");
      path.push({ state: { phase: "running", runs: 0 }, action: "Reserve" });
      const bound = await bindComputer(
        db,
        job,
        same ? target : { ...target, audience: "100000000000000002" },
      );
      assert.equal(bound.isOk(), same);
      if (outcome === "denied")
        path.push({ state: { phase: "running", member: false }, action: "Revoke" });
      if (outcome === "completed" || outcome === "unknown")
        path.push({ state: { phase: "running", runs: 1 }, action: "Dispatch" });
      if (outcome === "unknown") {
        await db.execute("UPDATE native_operations SET expires_at=0 WHERE state='running'");
        assert.equal((await reserveNative(db, { ...job, key: competing.key })).status, "unknown");
        assert.equal(await settleNative(db, job, { status: "completed", exitCode: 0 }), false);
      } else {
        const status = outcome;
        assert.equal(await settleNative(db, job, { status, exitCode: 0 }), true);
      }
      const result = await reserveNative(db, job);
      const phase = result.status === "recorded" ? "completed" : result.status;
      path.push({
        state: { phase },
        action: phase === "completed" ? "Snapshot" : phase === "unknown" ? "Lose" : "Decline",
      });
      traces.push(path);
    }
    return traces;
  } finally {
    db.close();
  }
}
