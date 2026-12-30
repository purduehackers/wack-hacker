/** @fileoverview A renderer may publish one review message and close it in place. */

import { assign, setup } from "xstate";

const context = { desiredRevision: 1, appliedRevision: 0, attempted: false };

/** The first send can have an unknown outcome. A close must never create a replacement card. */
export const paint = setup({
  types: { context },
  guards: {
    open: ({ context }) => context.desiredRevision === 1,
    unsent: ({ context }) => context.desiredRevision === 1 && !context.attempted,
    attempted: ({ context }) => context.attempted,
  },
  actions: {
    attempt: assign({ attempted: true }),
    apply: assign({ appliedRevision: ({ context }) => context.desiredRevision }),
    close: assign({ desiredRevision: 2, attempted: false }),
  },
}).createMachine({
  id: "paint",
  initial: "pending",
  context,
  states: {
    pending: {
      on: {
        claim: { target: "claimed", actions: "attempt" },
        timeout: { target: "uncertain", guard: "attempted" },
        close: [
          { target: "discarded", guard: "unsent", actions: "close" },
          { target: "uncertain", guard: "open", actions: "close" },
        ],
      },
    },
    claimed: {
      on: {
        release: "pending",
        discard: "discarded",
        timeout: "uncertain",
        ack: { target: "applied", actions: "apply" },
        close: { target: "uncertain", guard: "open", actions: "close" },
      },
    },
    applied: {
      on: { close: { target: "pending", guard: "open", actions: "close" } },
    },
    discarded: { type: "final" },
    uncertain: { type: "final" },
  },
});
