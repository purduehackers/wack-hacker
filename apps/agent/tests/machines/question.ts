/** @fileoverview An explicit reply reserves one input. Eve settles or rejects the same question. */

import { setup } from "xstate";

export const question = setup({}).createMachine({
  id: "question",
  initial: "open",
  states: {
    open: { on: { Ignore: "ignored", Reserve: "reserved" } },
    reserved: {
      on: {
        Compete: "reserved",
        Expire: "reserved",
        Supersede: "reserved",
        Revoke: "reserved",
        RequireApproval: "reserved",
        Reject: "rejected",
        Respond: "submitted",
      },
    },
    submitted: { on: { Acknowledge: "answered", LoseAck: "unknown" } },
    unknown: { on: { Retry: "answered" } },
    answered: { type: "final" },
    ignored: { type: "final" },
    rejected: { type: "final" },
  },
});
