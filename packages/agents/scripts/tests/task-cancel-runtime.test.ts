import { expect, test } from "bun:test";

import { probeActiveOwner, probeIdleOwner } from "./fixtures/cancel-runtime.ts";

test("installed Eve ignores a stale Stop while a newer turn runs and honors a matching Stop", async () => {
  expect(await probeActiveOwner()).toEqual({ stale: false, matching: true });
});

test.each([
  ["background", "turn_0", "cancel-working-tasks"],
  ["background", "turn_1", "cancel-working-tasks"],
  ["budget", "turn_0", "cancel-turn"],
] as const)(
  "installed Eve protects %s work from a late Stop for completed %s",
  async (scenario, requestedTurn, kind) => {
    const { deliveryId, ignored, stale, control } = await probeIdleOwner(scenario, requestedTurn);
    expect(ignored).toEqual([{ control: { deliveryId }, outcome: "ignored", source: "cancel" }]);
    expect(stale.kind).toBe("closed");
    expect(control.kind).toBe(kind);
  },
);
