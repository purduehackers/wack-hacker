/** @fileoverview Only verified memories may reach recall, subject to audience and evidence checks. */

import { setup } from "xstate";

const retire = { replace: "superseded", expire: "expired", revoke: "revoked", delete: "revoked" };

/** Model the fate of one record independently of the store and its SQL conditions. */
export const memory = setup({}).createMachine({
  id: "memory",
  initial: "candidate",
  states: {
    candidate: {
      on: {
        discard: "discarded",
        delete: "discarded",
        expire: "discarded",
        submit: "review",
        attest: "verified",
        merge: "merged",
      },
    },
    review: {
      on: { approve: "verified", reject: "rejected", expire: "expired", delete: "rejected" },
    },
    verified: { on: { dispute: "disputed", ...retire } },
    disputed: { on: { resolve: "verified", ...retire } },
    discarded: { type: "final" },
    rejected: { type: "final" },
    expired: { type: "final" },
    merged: { type: "final" },
    superseded: { type: "final" },
    revoked: { type: "final" },
  },
});
