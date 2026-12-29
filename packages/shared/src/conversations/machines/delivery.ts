/**
 * @fileoverview The invariant probe checks Redis delivery transitions against this model.
 * Runtime guards stay in Lua so Redis can check the guard and write atomically.
 */

import { setup } from "xstate";

/** Both terminal phases remove the record. Only expiry requires a timeout notice. */
export const DeliveryPhase = {
  Queued: "queued",
  Claimed: "claimed",
  Live: "live",
  Parked: "parked",
  RecoveryRequired: "recovery-required",
  Done: "done",
  Expired: "expired",
} as const;

export type DeliveryPhase = (typeof DeliveryPhase)[keyof typeof DeliveryPhase];

/** The model checks phase guards. Redis also checks lease identity and expiry. */
export interface DeliveryContext {
  /** Empty until Eve acknowledges the session. */
  readonly sessionId: string;
  /** Completion requires a durable render outcome. */
  readonly renderSettled: boolean;
}

/** No event carries a payload. One shape preserves the full event union in XState. */
export interface DeliveryEvent {
  type:
    | "CLAIM"
    | "MARK_LIVE"
    | "CONFIRM_SESSION"
    | "PARK"
    | "COMPLETE"
    | "LOSE_ACKNOWLEDGEMENT"
    | "EXPIRE";
}

/** Typed samples give XState the full context and event types. */
const contextShape: DeliveryContext = { sessionId: "", renderSettled: false };
const eventShape: DeliveryEvent = { type: "CLAIM" };

export const deliveryMachine = setup({
  types: { context: contextShape, events: eventShape },
  guards: {
    /** Keep the turn until Discord has a final render outcome. */
    renderSettled: ({ context }) => context.renderSettled,
    /** Nothing acknowledged the delivery, so nobody knows if the turn began. */
    unacknowledged: ({ context }) => context.sessionId === "",
  },
}).createMachine({
  id: "delivery",
  initial: DeliveryPhase.Queued,
  context: contextShape,
  states: {
    [DeliveryPhase.Queued]: { on: { CLAIM: DeliveryPhase.Claimed } },
    [DeliveryPhase.Claimed]: {
      on: { MARK_LIVE: DeliveryPhase.Live, EXPIRE: DeliveryPhase.Expired },
    },
    [DeliveryPhase.Live]: {
      on: {
        CONFIRM_SESSION: DeliveryPhase.Live,
        PARK: DeliveryPhase.Parked,
        // Eve may already own the turn. A retry risks a duplicate.
        LOSE_ACKNOWLEDGEMENT: { target: DeliveryPhase.RecoveryRequired, guard: "unacknowledged" },
        EXPIRE: DeliveryPhase.Expired,
      },
    },
    [DeliveryPhase.Parked]: {
      on: {
        CONFIRM_SESSION: DeliveryPhase.Parked,
        // A turn can resume on an answer and park again under the same delivery.
        PARK: DeliveryPhase.Parked,
        COMPLETE: { target: DeliveryPhase.Done, guard: "renderSettled" },
        EXPIRE: DeliveryPhase.Expired,
      },
    },
    // Only lease expiry can release a delivery in recovery.
    [DeliveryPhase.RecoveryRequired]: { on: { EXPIRE: DeliveryPhase.Expired } },
    [DeliveryPhase.Done]: { type: "final" },
    [DeliveryPhase.Expired]: { type: "final" },
  },
});
