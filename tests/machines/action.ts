/** @fileoverview External writes require approval. Only evidence can resolve a lost receipt. */
import { setup } from "xstate";

/** Model one provider operation independently of its SQL reservation and recovery code. */
export const action = setup({}).createMachine({
  id: "action",
  initial: "proposed",
  states: {
    proposed: { on: { submit: "pending", block: "denied" } },
    pending: {
      on: {
        approve: "authorized",
        reject: "denied",
        expire: "expired",
        revise: "invalidated",
        cancel: "invalidated",
      },
    },
    authorized: {
      on: {
        dispatch: "executing",
        edit: "invalidated",
        revoke: "invalidated",
        expire: "invalidated",
        cancel: "invalidated",
      },
    },
    executing: { on: { confirm: "confirmed", fail: "failed", timeout: "unknown" } },
    unknown: { on: { found: "confirmed", absent: "failed" } },
    denied: { type: "final" },
    expired: { type: "final" },
    invalidated: { type: "final" },
    confirmed: { type: "final" },
    failed: { type: "final" },
  },
});
