/** @fileoverview Replay Verdex role changes and ownership checks against the resource model. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { via } from "@wack/verification/check.ts";

import { ActionStore } from "../lib/actions.ts";
import { checkEffect, effectRequest } from "../lib/effects.ts";
import { decide, effectiveCapabilities } from "../lib/policy.ts";

export const coverage = [
  "allowed",
  "approval",
  "denied",
  "denied",
  "denied",
  "allowed",
  "allowed",
  "denied",
  "denied",
  "executed",
  "executed",
  "denied",
];
export const requiredSteps = ["Move Check", "Revoke Check", "Move Execute", "Move Revoke Execute"];
export const witnesses = {
  owner: "Check",
  routine: "Check",
  admin: "Check",
  role: "Check",
  channel: "Move Check",
  "stale-write": "Execute",
  "write-room": "Move Execute",
};

function trace(
  role: "admin" | "organizer" | "member",
  scope: "public" | "team" | "personal" | "admin",
  owner: boolean,
  change?: "Move" | "Revoke",
) {
  const before = { phase: "start", role, scope, owner, moved: false };
  const actor = change === "Revoke" ? "member" : role;
  const current = { ...before, role: actor, moved: change === "Move" };
  const resource = scope === "public" ? "public.read" : "organization.read";
  const grants = effectiveCapabilities({
    principal: { kind: "member", userId: "810000000000000001" },
    organizer: actor !== "member",
    workflow: [resource],
    provider: [resource],
  });
  const decision =
    scope === "public" || scope === "team"
      ? owner && grants.includes(resource)
        ? "allow"
        : "deny"
      : decide(actor, scope, scope === "admin" ? "membership" : "read", owner);
  const phase = decision === "deny" ? "denied" : decision === "allow" ? "allowed" : "approval";
  const after = { ...current, phase };
  return change ? via([before, current, after], change, "Check") : via([before, after], "Check");
}

async function execute(moved: boolean, revoked: boolean) {
  const db = createClient({ url: "file::memory:" });
  try {
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../../../migrations/0004_operations.sql")).text(),
    );
    const store = new ActionStore(db, () => 1);
    const parent = "810000000000000002";
    const scope = {
      owner: "810000000000000001",
      source: "810000000000000003",
      parent,
      thread: parent,
      organizer: true,
    };
    const effect = {
      kind: "announce",
      content: "Doors open.",
      channelId: moved ? "810000000000000004" : parent,
    } as const;
    const proposal = effectRequest(scope, effect, {
      sessionId: "s",
      turnId: "t",
      interactionId: "i",
      callId: "c",
      expiresAt: 30_000,
    });
    assert.equal(proposal.destination, effect.channelId);
    const start = { phase: "start", scope: "team", owner: true, role: "organizer", moved: false };
    const here = { ...start, moved };
    const final = { ...here, role: revoked ? "member" : "organizer" };
    let role = here.role;
    const checked = new Set<string>();
    const check = (actor: string) =>
      checkEffect(scope, effect, actor, async (auth) => {
        assert.ok(auth);
        checked.add(String(auth.attributes.channelId));
        return role === "organizer" && auth.principalId === scope.owner;
      });
    assert.ok((await store.propose(proposal, check)).isOk());
    assert.ok((await store.decide(proposal, scope.owner, true, check)).isOk());
    role = final.role;
    checked.clear();
    let sends = 0;
    const result = await store.dispatch(proposal, check, async () => {
      sends++;
      return { status: "confirmed", providerReceipt: "message-1" };
    });
    assert.ok(result.isOk());
    assert.equal(result.value.status, revoked ? "invalidated" : "confirmed");
    if (sends) assert.deepEqual(checked, new Set([parent, effect.channelId]));
    const after = { ...final, phase: sends ? "executed" : "denied" };
    if (!moved) return via([start, after], "Execute");
    return revoked
      ? via([start, here, final, after], "Move", "Revoke", "Execute")
      : via([start, here, after], "Move", "Execute");
  } finally {
    db.close();
  }
}

/** Exercise all outcomes, including moving an active session and losing an administrator role. */
export async function paths() {
  return [
    trace("organizer", "team", true, "Move"),
    trace("admin", "admin", true),
    trace("admin", "personal", false),
    trace("admin", "admin", true, "Revoke"),
    trace("organizer", "admin", true),
    trace("member", "personal", true),
    trace("member", "public", true, "Move"),
    trace("member", "team", true, "Move"),
    trace("organizer", "team", true, "Revoke"),
    await execute(false, false),
    await execute(true, false),
    await execute(true, true),
  ];
}
