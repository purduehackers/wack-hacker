/**
 * @fileoverview The render model checks when a delivery can finish.
 * Discord shows the final state on success. A permanent failure, such as
 * a missing message, also lets the renderer release the delivery.
 */

import { setup } from "xstate";

export const RenderPhase = {
  /** A renderer can claim the latest intent. */
  Unclaimed: "unclaimed",
  /** A renderer holds the lease for Discord writes. */
  Claimed: "claimed",
  Applied: "applied",
  Discarded: "discarded",
} as const;

export type RenderPhase = (typeof RenderPhase)[keyof typeof RenderPhase];

export interface RenderContext {
  /** A newer intent sends the dispatch back to the queue for another render. */
  readonly desiredRevision: number;
  readonly appliedRevision: number;
  /** Only a terminal intent produces a terminal paint. */
  readonly terminal: boolean;
}

/** One shape, for the reason given on `DeliveryEvent`. */
export interface RenderEvent {
  type: "CLAIM" | "PUBLISH" | "SETTLE" | "DISCARD" | "RELEASE";
}

const contextShape: RenderContext = { desiredRevision: 0, appliedRevision: 0, terminal: false };
const eventShape: RenderEvent = { type: "CLAIM" };

export const renderMachine = setup({
  types: { context: contextShape, events: eventShape },
  guards: {
    /** Caught up *and* terminal, so the outcome is durable. */
    settled: ({ context }) =>
      context.terminal && context.appliedRevision >= context.desiredRevision,
  },
}).createMachine({
  id: "render",
  initial: RenderPhase.Unclaimed,
  context: contextShape,
  states: {
    [RenderPhase.Unclaimed]: {
      on: {
        CLAIM: RenderPhase.Claimed,
        // A new intent leaves the lease open for the next renderer.
        PUBLISH: RenderPhase.Unclaimed,
        DISCARD: RenderPhase.Discarded,
      },
    },
    [RenderPhase.Claimed]: {
      on: {
        PUBLISH: RenderPhase.Claimed,
        SETTLE: [
          { target: RenderPhase.Applied, guard: "settled" },
          // Release the lease so the sweep can pick up later revisions.
          { target: RenderPhase.Unclaimed },
        ],
        RELEASE: RenderPhase.Unclaimed,
        DISCARD: RenderPhase.Discarded,
      },
    },
    // A resumed turn can publish again under the same dispatch.
    // The new revision clears the previous outcome.
    [RenderPhase.Applied]: {
      on: { PUBLISH: RenderPhase.Unclaimed, DISCARD: RenderPhase.Discarded },
    },
    [RenderPhase.Discarded]: { on: { PUBLISH: RenderPhase.Unclaimed } },
  },
});
