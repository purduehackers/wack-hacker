/** @fileoverview Replay the real SQL writer lock, generation binding, receipts and crash recovery. */

import assert from "node:assert/strict";
import { join } from "node:path";

import { createClient } from "@libsql/client";

import { reserveNative, settleNative, bindComputer } from "../agent/lib/sandbox/native-store.ts";
import { deliveryFiles, stageFiles } from "../lib/artifacts.ts";

const outcomes = ["completed", "unknown", "unavailable", "denied"] as const;
export const coverage = [...outcomes, "attached", "withheld", "withheld"];
export const requiredSteps = [
  "Snapshot Export",
  "Snapshot Revoke Export",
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
  digest: "Export",
  audience: "Export",
};

/** A crash leaves no live writer after expiry, but a second call still cannot repeat the command. */
export async function paths() {
  const db = createClient({ url: "file::memory:" });
  const target = { name: "shared", audience: "100000000000000001" };
  const traces: Path[] = [];
  const env = {
    DISCORD_BOT_CLIENT_ID: "100000000000000003",
    WACK_ORGANIZER_SANDBOX_CHANNEL_ID: target.audience,
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    for (const file of ["0006_native", "0007_native_lifecycle", "0012_artifacts"])
      await db.executeMultiple(
        await Bun.file(join(import.meta.dir, "../../../migrations", file + ".sql")).text(),
      );
    for (const [index, outcome] of outcomes.entries()) {
      const key = String(index).repeat(64);
      const job = { workspace: "organizer:shared", key, fingerprint: key, effect: key };
      const competing = { ...job, key: "a".repeat(64), effect: "a".repeat(64) };
      const same = outcome !== "unavailable";
      const path: Path = [{ state: { phase: "idle", same } }];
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
    await exportsFor(db, target.audience, traces);
    return traces;
  } finally {
    db.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

type Path = {
  state: { phase: string; same?: boolean; member?: boolean; runs?: number };
  action?: string;
}[];
async function exportsFor(db: ReturnType<typeof createClient>, audience: string, traces: Path[]) {
  const job = {
    parent: audience,
    thread: audience,
    owner: "100000000000000005",
    organizer: true,
    source: "100000000000000006",
    session: "session",
    turn: "turn",
  };
  const stored = await stageFiles(db, { ...job, workspace: "native" }, "export", [
    { name: "demo.png", description: "", bytes: Buffer.from("demo") },
  ]);
  assert.ok(stored.isOk());
  const completed = traces[0];
  assert.ok(completed);
  for (const mode of ["original", "revoked", "corrupt"]) {
    const revoked = mode === "revoked";
    if (mode === "corrupt") await db.execute("UPDATE discord_artifacts SET content='YmFkcw=='");
    const answer = await deliveryFiles(
      job,
      { session: job.session, turn: job.turn, files: stored.value.files },
      db,
      async (_, cap) => !revoked || cap !== "workspace.native",
    );
    const path = [...completed];
    if (revoked) path.push({ state: { phase: "completed", member: false }, action: "Revoke" });
    path.push({ state: { phase: answer.isOk() ? "attached" : "withheld" }, action: "Export" });
    traces.push(path);
  }
}
