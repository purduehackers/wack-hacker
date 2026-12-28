import { expect, mock, test } from "bun:test";

import type { ScheduleClaim } from "@repo/shared/conversations";
import { Transient } from "@repo/shared/errors";
import type { ScheduledFirePayload } from "@repo/shared/wire";
import { Result } from "better-result";

import { admitScheduledFire } from "./queue.ts";

const payload: ScheduledFirePayload = {
  scheduleId: "213f4a4c-2fee-4436-b49a-a80f4d12c724",
  occurrenceId: "BPSnbI5DSJyBOQ4_ZBV7gA",
  ownerId: "123456789012345678",
  channelId: "234567890123456789",
  description: "Workshop reminder",
  actionType: "message",
  prompt: "Workshop starts in ten minutes.",
  attemptNumber: 1,
  finalAttempt: false,
  scheduledFor: "2026-12-03T12:00:00.000Z",
};

function fixture(initial: ScheduleClaim = "claimed") {
  let receipt = initial;
  let claimToken = "";
  const calls: string[] = [];
  const deps: Parameters<typeof admitScheduledFire>[0] = {
    reporter: { emit: (event) => calls.push(event.op) },
    store: {
      schedules: {
        claim: async (_, token) => {
          claimToken = token;
          return receipt;
        },
        complete: async (fire, token) => {
          calls.push("complete");
          expect(fire).toEqual(payload);
          expect(token).toBe(claimToken);
          receipt = "accepted";
          return true;
        },
        release: async (occurrenceId, token) => {
          calls.push("release");
          expect(occurrenceId).toBe(payload.occurrenceId);
          expect(token).toBe(claimToken);
          return true;
        },
      },
    },
    schedules: {
      admit: async () => {
        calls.push("admit");
        return Result.ok(undefined);
      },
    },
  };
  const fire = () => admitScheduledFire(deps, payload, async () => Result.ok(undefined));
  return { calls, deps, fire };
}

test("a retry after a lost response skips an accepted occurrence", async () => {
  const { calls, fire } = fixture();
  expect(Result.isOk(await fire())).toBe(true);
  expect(Result.isOk(await fire())).toBe(true);
  expect(calls).toEqual(["admit", "complete"]);
});

test("a concurrent attempt leaves the other attempt's claim intact", async () => {
  const { calls, fire } = fixture("in-progress");
  expect(await fire()).toMatchObject({
    status: "error",
    error: { operation: "agent.schedule.claim" },
  });
  expect(calls).toEqual([]);
});

test("a failed admission returns its error and releases its claim", async () => {
  const { calls, deps, fire } = fixture();
  const failure = new Transient({ operation: "Discord", detail: "gateway unavailable" });
  deps.schedules.admit = async () => Result.err(failure);
  expect(await fire()).toEqual(Result.err(failure));
  expect(calls).toEqual(["release"]);
});

test("a failed cleanup reports the release error and preserves the admission failure", async () => {
  const { calls, deps, fire } = fixture();
  const failure = new Transient({ operation: "Discord", detail: "message timed out" });
  deps.schedules.admit = async () => Result.err(failure);
  deps.store.schedules.release = mock(async () => false).mockRejectedValueOnce(
    new Transient({ operation: "Redis", detail: "receipt store unavailable" }),
  );
  expect(await fire()).toEqual(Result.err(failure));
  expect(calls).toEqual(["agent.schedule.release"]);
});

test("loss of receipt ownership prevents a successful acknowledgement", async () => {
  const { calls, deps, fire } = fixture();
  deps.store.schedules.complete = async () => false;
  expect(await fire()).toMatchObject({
    status: "error",
    error: { operation: "agent.schedule.complete" },
  });
  expect(calls).toEqual(["admit", "release"]);
});
