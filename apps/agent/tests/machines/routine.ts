/** @fileoverview A scheduler may reclaim abandoned work only before submission to Discord. */

import { setup } from "xstate";

const unfinished = {
  RECOVER: "claimed",
  EXPIRE: "expired",
  skipped: "skipped",
  cancelled: "cancelled",
  failed: "failed",
};

/** Uppercase events require the clock or a new lease. A worker cannot issue them via advance. */
export const routine = setup({}).createMachine({
  id: "routine",
  initial: "scheduled",
  states: {
    scheduled: { on: { DUE: "eligible", EXPIRE: "expired" } },
    eligible: { on: { CLAIM: "claimed", EXPIRE: "expired" } },
    claimed: { on: { ...unfinished, investigating: "investigating" } },
    investigating: { on: { ...unfinished, prepared: "prepared" } },
    prepared: { on: { ...unfinished, submitted: "submitted" } },
    submitted: {
      on: {
        completed: "completed",
        cancelled: "cancelled",
        unknown: "unknown",
        RECOVER: "unknown",
      },
    },
    completed: { type: "final" },
    skipped: { type: "final" },
    cancelled: { type: "final" },
    expired: { type: "final" },
    failed: { type: "final" },
    unknown: { type: "final" },
  },
});
