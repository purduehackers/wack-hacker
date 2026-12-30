/** @fileoverview Replay actual discovery and disclosure decisions, including a changing audience. */

import { via } from "@wack/verification/check.ts";

import { capability, effectiveCapabilities, permits } from "../lib/policy.ts";

export const coverage = ["delivered", "denied", "withheld", "delivered", "withheld", "withheld"];
export const requiredSteps = [
  "Investigate Disclose",
  "Investigate Widen Disclose",
  "Investigate Revoke Disclose",
];
export const witnesses = {
  role: "Investigate",
  "room-gate": "Investigate",
  stale: "Investigate Revoke Disclose",
  audience: "Investigate Disclose",
};

function trace(staff: boolean, room: boolean, internal: boolean, change?: "Revoke" | "Widen") {
  const initial = { staff, private: room, internal, phase: "requested" };
  const grants = effectiveCapabilities({
    principal: { kind: "member", userId: "100000000000000001" },
    organizer: staff,
    audience: room ? "organizers" : "public",
    channel: {
      environment: room ? "organizer" : "community",
      initiative: "off",
      memory: "ephemeral",
      capabilities: room ? capability.options : ["public.read"],
      cooldownSeconds: 0,
      dailyBudget: 0,
    },
    workflow: capability.options,
    provider: capability.options,
  });
  const read = grants.includes(internal ? "organization.read" : "public.read");
  const result = { ...initial, phase: read ? "searched" : "denied" };
  if (!read) return via([initial, result], "Investigate");
  const current = {
    ...result,
    staff: staff && change !== "Revoke",
    private: room && change !== "Widen",
  };
  const visible = permits(
    "disclose",
    current.staff,
    current.private ? "organizers" : "public",
    internal ? "organizers" : "public",
  );
  const final = { ...current, phase: visible ? "delivered" : "withheld" };
  return change
    ? via([initial, result, current, final], "Investigate", change, "Disclose")
    : via([initial, result, final], "Investigate", "Disclose");
}

/** The same investigation in either room has different disclosure outcomes. */
export function paths() {
  return [
    trace(false, false, false),
    trace(false, false, true),
    trace(true, false, true),
    trace(true, true, true),
    trace(true, true, true, "Widen"),
    trace(true, true, true, "Revoke"),
  ];
}
