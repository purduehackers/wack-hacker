/** @fileoverview Simulate replay, contention and shutdown at the cancellation queue boundary. */
import { expect, mock, test } from "bun:test";

import type { CancellationStatus, TaskControl } from "@repo/shared/conversations";
import { Transient } from "@repo/shared/errors";
import type { Reporter, WideEvent } from "@repo/shared/result/observe";
import type { CancelRequestPayload, CancelResponse } from "@repo/shared/wire";
import { Result } from "better-result";

import { createCancellationQueue } from "./cancel.ts";

type Dependencies = Parameters<typeof createCancellationQueue>[0];

function stop(index: number): CancelRequestPayload {
  return {
    continuationKey: "100000000000000001",
    dispatchId: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    sessionId: "original-session",
    eveTurnId: `turn_${index}`,
    renderRevision: 4,
    anchorMessageId: "100000000000000002",
    channelId: "100000000000000001",
    interactionId: `20000000000000000${index}`,
    principal: {
      userId: "100000000000000003",
      username: "member",
      nickname: "Member",
      memberRoles: [],
    },
  };
}

function receipt(payload: CancelRequestPayload): TaskControl {
  return {
    capability: "exact-turn-cancel-v1",
    sessionId: payload.sessionId,
    eveTurnId: payload.eveTurnId,
    request: { payload, status: "pending" },
  };
}

function fixture(...requests: CancelRequestPayload[]) {
  const controls = new Map(requests.map((payload) => [payload.dispatchId, receipt(payload)]));
  const index = new Set(controls.keys());
  const reports: WideEvent[] = [];
  const defects: Parameters<Reporter["captureDefect"]>[1][] = [];
  const request = mock(async (payload: CancelRequestPayload): Promise<CancellationStatus> => {
    const previous = controls.get(payload.dispatchId)?.request;
    if (previous) return previous.status;
    controls.set(payload.dispatchId, receipt(payload));
    index.add(payload.dispatchId);
    return "pending";
  });
  const acknowledge = mock(
    async (payload: CancelRequestPayload, status: Exclude<CancelResponse["status"], "busy">) => {
      const saved = controls.get(payload.dispatchId)?.request;
      if (saved?.payload.interactionId !== payload.interactionId) return;
      saved.status = status;
      index.delete(payload.dispatchId);
    },
  );
  const read = mock(async (id: string) => controls.get(id));
  const pending = mock(async () => [...index]);
  const cancellations = {
    request,
    acknowledge,
    read,
    pending,
    forgetPending: async (id: string) => {
      index.delete(id);
    },
  };
  const sendCancel = mock<Dependencies["eve"]["sendCancel"]>(async () =>
    Result.ok({ ok: true, status: "accepted" }),
  );
  const supportsCancel = mock(async () => true);
  const deps: Dependencies = {
    store: { cancellations },
    eve: { sendCancel, supportsCancel },
    reporter: {
      emit: (event) => reports.push(event),
      captureDefect: (_error, context) => defects.push(context),
    },
  };
  let stopped = false;
  const recovery = createCancellationQueue(deps, () => stopped);
  const shutdown = () => {
    stopped = true;
  };
  async function sweep() {
    recovery.wake();
    await recovery.drain();
  }
  return {
    controls,
    index,
    request,
    acknowledge,
    pending,
    read,
    sendCancel,
    supportsCancel,
    reports,
    defects,
    recovery,
    sweep,
    shutdown,
  };
}

test("a second click leaves the first interaction and its original role snapshot for recovery", async () => {
  const original = stop(1);
  const f = fixture(original);
  const next = {
    ...original,
    interactionId: "300000000000000002",
    principal: { ...original.principal, memberRoles: ["400000000000000001"] },
  };
  expect(await f.recovery.request(next)).toBe("pending");
  expect(f.sendCancel).not.toHaveBeenCalled();
  await f.sweep();
  expect(f.sendCancel).toHaveBeenCalledWith(original);
  expect(f.acknowledge).toHaveBeenCalledWith(original, "accepted");
  expect(await f.recovery.request(next)).toBe("accepted");
  expect(f.sendCancel).toHaveBeenCalledTimes(1);
  expect(f.index.size).toBe(0);
});

test("a replay and a sweep cannot race a click that is still waiting for Eve", async () => {
  const f = fixture();
  const command = stop(1);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  f.sendCancel.mockImplementationOnce(async () => {
    started.resolve();
    await reply.promise;
    return Result.ok({ ok: true, status: "accepted" });
  });
  const click = f.recovery.request(command);
  await started.promise;
  f.recovery.wake();
  expect(await f.recovery.request(command)).toBe("pending");
  reply.resolve();
  expect(await click).toBe("accepted");
  await f.recovery.drain();
  expect(f.sendCancel.mock.calls).toEqual([[command]]);
});

test("a runtime without scoped cancellation cannot enqueue a command", async () => {
  const f = fixture();
  f.supportsCancel.mockResolvedValueOnce(false);
  expect(await f.recovery.request(stop(1))).toBe("unsupported");
  expect(f.request).not.toHaveBeenCalled();
  expect(f.sendCancel).not.toHaveBeenCalled();
});

test("a click saves its command while both delivery slots are occupied", async () => {
  const f = fixture(stop(1), stop(2));
  const reply = Promise.withResolvers<void>();
  f.sendCancel.mockImplementation(async () => {
    await reply.promise;
    return Result.ok({ ok: true, status: "accepted" });
  });
  f.recovery.wake();
  await Bun.sleep(0);
  const third = stop(3);
  expect(await f.recovery.request(third)).toBe("pending");
  expect(f.controls.get(third.dispatchId)).toEqual(receipt(third));
  expect(f.sendCancel).toHaveBeenCalledTimes(2);
  reply.resolve();
  await f.recovery.drain();
  await f.sweep();
  expect(f.sendCancel).toHaveBeenLastCalledWith(third);
  expect(f.index.size).toBe(0);
});

test.each(["accepted", "no-active-turn", "stale", "unsupported", "busy"] as const)(
  "local %s admission stops before another delivery",
  async (status) => {
    const f = fixture();
    f.request.mockResolvedValueOnce(status);
    expect(await f.recovery.request(stop(1))).toBe(status);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.sendCancel).not.toHaveBeenCalled();
  },
);

test("a vanished or settled receipt between admission and read stops delivery", async () => {
  const payload = stop(1);
  const f = fixture(payload);
  f.read.mockResolvedValueOnce(undefined);
  expect(await f.recovery.request(payload)).toBe("stale");
  const previous = receipt(payload);
  previous.request = { payload, status: "no-active-turn" };
  f.read.mockResolvedValueOnce(previous);
  expect(await f.recovery.request(payload)).toBe("no-active-turn");
  expect(f.sendCancel).not.toHaveBeenCalled();
});

test("a lost reply and busy ingress preserve the saved request until recovery acknowledges it", async () => {
  const payload = stop(1);
  const f = fixture();
  f.sendCancel
    .mockImplementationOnce(async () => {
      expect(f.controls.get(payload.dispatchId)).toEqual(receipt(payload));
      return Result.err(new Transient({ operation: "HTTP", detail: "reply lost" }));
    })
    .mockResolvedValueOnce(Result.ok({ ok: true, status: "busy" }));
  expect(await f.recovery.request(payload)).toBe("pending");
  expect(f.reports).toMatchObject([
    {
      op: "agent.cancel.delivery",
      status: "error",
      attributes: { dispatchId: payload.dispatchId },
    },
  ]);
  await f.sweep();
  expect(f.acknowledge).not.toHaveBeenCalled();
  expect(f.index.has(payload.dispatchId)).toBe(true);
  await f.sweep();
  expect(f.sendCancel.mock.calls).toEqual([[payload], [payload], [payload]]);
  expect(f.acknowledge).toHaveBeenCalledWith(payload, "accepted");
  expect(f.index.size).toBe(0);
});

test("recovery prunes expired and terminal receipts without making HTTP requests", async () => {
  const expired = stop(1);
  const settled = stop(2);
  const f = fixture(expired, settled);
  f.controls.delete(expired.dispatchId);
  f.controls.set(settled.dispatchId, {
    ...receipt(settled),
    request: { payload: settled, status: "accepted" },
  });
  await f.sweep();
  expect(f.sendCancel).not.toHaveBeenCalled();
  expect(f.index.size).toBe(0);
});

test("a failed scan or unreadable record cannot strand the next dispatch", async () => {
  const broken = stop(1);
  const ready = stop(2);
  const f = fixture(broken, ready);
  f.pending.mockRejectedValueOnce(new Error("offline"));
  f.read.mockRejectedValueOnce(new Error("invalid receipt"));
  await f.sweep();
  await f.sweep();
  expect(f.defects).toEqual([
    { op: "agent.cancel.scan" },
    { op: "agent.cancel.recover", attributes: { dispatchId: broken.dispatchId } },
  ]);
  expect(f.sendCancel.mock.calls).toEqual([[ready]]);
  expect([...f.index]).toEqual([broken.dispatchId]);
  await f.sweep();
  expect(f.sendCancel.mock.calls).toEqual([[ready], [broken]]);
});

test("recovery rotates past pending requests and skips an active Redis read", async () => {
  const first = stop(1);
  const second = stop(2);
  const third = stop(3);
  const f = fixture(first, second, third);
  const blockedRead = Promise.withResolvers<TaskControl>();
  const blockedHttp = Promise.withResolvers<void>();
  f.read.mockReturnValueOnce(blockedRead.promise);
  f.sendCancel.mockImplementationOnce(async () => {
    await blockedHttp.promise;
    return Result.ok({ ok: true, status: "busy" });
  });
  f.recovery.wake();
  f.recovery.wake();
  await Bun.sleep(0);
  expect(f.pending).toHaveBeenCalledTimes(1);
  expect(f.sendCancel.mock.calls).toEqual([[second]]);
  expect(f.read).toHaveBeenCalledTimes(2);
  blockedHttp.resolve();
  await Bun.sleep(0);
  f.recovery.wake();
  await Bun.sleep(0);
  expect(f.sendCancel.mock.calls).toEqual([[second], [third]]);
  expect(f.read).toHaveBeenCalledTimes(3);
  // A scan that wraps around to the blocked dispatch must skip it and retry the busy one.
  f.recovery.wake();
  await Bun.sleep(0);
  expect(f.read.mock.calls).toEqual([
    [first.dispatchId],
    [second.dispatchId],
    [third.dispatchId],
    [second.dispatchId],
  ]);
  blockedRead.resolve(receipt(first));
  await f.recovery.drain();
  expect(f.sendCancel.mock.calls).toEqual([[second], [third], [second], [first]]);
  expect(f.index.size).toBe(0);
});

test("shutdown drains an in-flight HTTP request while refusing new scans", async () => {
  const first = stop(1);
  const ready = stop(2);
  const f = fixture(first, ready);
  const http = Promise.withResolvers<void>();
  f.sendCancel.mockImplementationOnce(async () => {
    await http.promise;
    return Result.ok({ ok: true, status: "accepted" });
  });
  f.recovery.wake();
  await Bun.sleep(0);
  expect(f.acknowledge.mock.calls).toEqual([[ready, "accepted"]]);
  f.shutdown();
  f.recovery.wake();
  let drained = false;
  const drain = f.recovery.drain().then(() => {
    drained = true;
  });
  await Bun.sleep(0);
  expect(drained).toBe(false);
  expect(f.pending).toHaveBeenCalledTimes(1);
  http.resolve();
  await drain;
  expect(f.acknowledge.mock.calls).toEqual([
    [ready, "accepted"],
    [first, "accepted"],
  ]);
  expect(f.index.size).toBe(0);
});

test("shutdown during an index scan leaves its work for the next process", async () => {
  const command = stop(1);
  const f = fixture(command);
  const scan = Promise.withResolvers<string[]>();
  f.pending.mockReturnValueOnce(scan.promise);
  f.recovery.wake();
  f.shutdown();
  scan.resolve([command.dispatchId]);
  await f.recovery.drain();
  expect(f.read).not.toHaveBeenCalled();
  expect(f.sendCancel).not.toHaveBeenCalled();
  expect(f.index.has(command.dispatchId)).toBe(true);
});
