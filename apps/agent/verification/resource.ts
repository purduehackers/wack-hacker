/** @fileoverview Replay Verdex role changes and ownership checks against the resource model. */
import { via } from "@wack/verification/check.ts";

import { decide } from "../lib/policy.ts";

export const coverage = ["allowed", "approval", "denied", "denied", "denied", "allowed"];
export const requiredSteps = ["Move Check", "Revoke Check"];
export const witnesses = {
  owner: "Check",
  routine: "Check",
  admin: "Check",
  role: "Check",
  channel: "Move Check",
};

function trace(
  role: "admin" | "organizer" | "member",
  scope: "team" | "personal" | "admin",
  owner: boolean,
  change?: "Move" | "Revoke",
) {
  const before = { phase: "start", role, scope, owner, moved: false };
  const actor = change === "Revoke" ? "member" : role;
  const current = { ...before, role: actor, moved: change === "Move" };
  const decision = decide(actor, scope, scope === "admin" ? "ask_second_admin" : "allow", owner);
  const phase = decision === "deny" ? "denied" : decision === "allow" ? "allowed" : "approval";
  const after = { ...current, phase };
  return change ? via([before, current, after], change, "Check") : via([before, after], "Check");
}

/** Exercise all outcomes, including moving an active session and losing an administrator role. */
export function paths() {
  return [
    trace("organizer", "team", true, "Move"),
    trace("admin", "admin", true),
    trace("admin", "personal", false),
    trace("admin", "admin", true, "Revoke"),
    trace("organizer", "admin", true),
    trace("member", "personal", true),
  ];
}
