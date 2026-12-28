/**
 * @fileoverview The invariant probe predicts each legal transition here.
 * It compares the prediction with the phase that Redis actually records.
 */

import { transition } from "xstate";

import type { DeliveryContext, DeliveryEvent, DeliveryPhase } from "./delivery.ts";
import { deliveryMachine, DeliveryPhase as Delivery } from "./delivery.ts";
import type { RenderContext, RenderEvent, RenderPhase } from "./render.ts";
import { renderMachine, RenderPhase as Render } from "./render.ts";

export { DeliveryPhase } from "./delivery.ts";
export type { DeliveryContext, DeliveryEvent } from "./delivery.ts";
export { RenderPhase } from "./render.ts";
export type { RenderContext, RenderEvent } from "./render.ts";

/** Look up the next delivery phase if the current state permits the event. */
export function allowsDelivery(
  phase: DeliveryPhase,
  context: DeliveryContext,
  event: DeliveryEvent,
): DeliveryPhase | undefined {
  const snapshot = deliveryMachine.resolveState({ value: phase, context });
  const next = snapshot.can(event) ? transition(deliveryMachine, snapshot, event)[0] : undefined;
  return phaseOf(Delivery, next?.value);
}

/** Look up the next render phase if the current state permits the event. */
export function allowsRender(
  phase: RenderPhase,
  context: RenderContext,
  event: RenderEvent,
): RenderPhase | undefined {
  const snapshot = renderMachine.resolveState({ value: phase, context });
  const next = snapshot.can(event) ? transition(renderMachine, snapshot, event)[0] : undefined;
  return phaseOf(Render, next?.value);
}

/** Both machines use flat states. Reject nested XState values and unknown phases. */
function phaseOf<T extends string>(known: Record<string, T>, value: unknown): T | undefined {
  return Object.values(known).find((candidate) => candidate === value);
}
