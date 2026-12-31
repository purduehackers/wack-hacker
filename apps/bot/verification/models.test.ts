import { verify, via } from "@wack/verification/check.ts";

import { communityPaths } from "../tests/machines/community.ts";
import * as ownership from "./ownership.ts";
import * as welcome from "./welcome.ts";

/** Both Redis claim orders must remain reachable for each legacy key family. */
function overlapPaths() {
  return ["event", "schedule"].flatMap((slot) => {
    const start = { phase: "tick", reason: "valid", slot, legacy: "waiting", reserved: false };
    const old = { ...start, reserved: true, owner: 0, legacy: "won", receipt: "none" };
    const claim = { ...start, reserved: true, phase: "claimed", owner: 1, receipt: "claimed" };
    const confirmed = { ...claim, phase: "confirmed", receipt: "confirmed", calls: 1 };
    return [
      via([start, old, { ...old, phase: "skipped" }], "Legacy", "Occupied"),
      slot === "event"
        ? via([start, claim, { ...claim, legacy: "blocked" }], "Claim", "Legacy")
        : via(
            [
              start,
              claim,
              { ...claim, phase: "executing" },
              confirmed,
              { ...confirmed, legacy: "blocked" },
            ],
            "Claim",
            "Dispatch",
            "Confirm",
            "Legacy",
          ),
    ];
  });
}

verify(import.meta.dir, {
  Ownership: ownership,
  Welcome: welcome,
  Community: {
    paths: () => [...communityPaths(), ...overlapPaths()],
    coverage: [
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
      "confirmed",
      "unknown",
      "skipped",
      "confirmed",
      "skipped",
      "unknown",
      "skipped",
      "claimed",
      "skipped",
      "confirmed",
    ],
    requiredSteps: [
      "Reject",
      "Claim Dispatch Unknown",
      "Claim Change Withdraw",
      "Handoff Claim Dispatch Confirm",
      "Claim Handoff Withdraw",
      "Claim Dispatch Handoff Unknown",
      "Legacy Occupied",
      "Claim Legacy",
      "Claim Dispatch Confirm Legacy",
    ],
    witnesses: {
      "ignore-event": "Legacy Claim",
      "ignore-schedule": "Legacy Claim",
      "omit-event": "Claim Legacy",
      "omit-schedule": "Claim Legacy",
      bot: "Claim",
      policy: "Claim",
      disabled: "Claim",
      stale: "Claim",
      future: "Claim",
      cron: "Claim",
      alignment: "Claim",
      recheck: "Claim Change Dispatch",
      writer: "Claim Handoff Dispatch",
      late: "Dispatch Handoff Confirm",
      ack: "Dispatch Unknown",
      abandoned: "Dispatch Handoff Unknown Replay",
      unknown: "Dispatch Unknown Replay",
      duplicate: "Dispatch Confirm Replay",
    },
  },
});
