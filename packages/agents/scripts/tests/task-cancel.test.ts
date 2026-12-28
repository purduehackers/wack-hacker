/** @fileoverview Stop may target only an authorized, current turn on its fixed Eve session. */
import { expect, mock, test } from "bun:test";

import type { CancellationStatus } from "@repo/shared/conversations";
import { decodeCancelRequestPayload, type CancelRequestPayload } from "@repo/shared/wire";
import { Result } from "better-result";
import { SessionNotActiveError, type ActiveTurnSnapshot } from "eve/sessions";

import {
  cancelDiscordTask,
  EXACT_TURN_CANCEL_SUPPORTED,
} from "../../agent/lib/discord/cancellation.ts";

const command: CancelRequestPayload = {
  continuationKey: "100000000000000001",
  channelId: "100000000000000001",
  dispatchId: "ae57a3aa-c073-4652-a9e4-353b246a1595",
  sessionId: "session-stop",
  eveTurnId: "turn-77",
  anchorMessageId: "100000000000000002",
  interactionId: "100000000000000003",
  renderRevision: 7,
  principal: {
    userId: "100000000000000004",
    username: "member",
    nickname: "Member",
    memberRoles: [],
  },
};

const turn: ActiveTurnSnapshot = {
  status: "paused",
  waitingOn: ["approval"],
  caller: { id: command.principal.userId, type: "user" },
  turnId: command.eveTurnId,
};

function setup() {
  const authorize = mock(async (): Promise<CancellationStatus> => "pending");
  const acknowledge = mock(async () => {});
  const cancel = mock(async (_options: { turnId: string }) => ({
    sessionId: command.sessionId,
    deliveryId: "cancel-request",
  }));
  const getTurnState = mock(async () => turn);
  const attach = mock((id: string) => ({ id, getTurnState, cancel }));
  const execute = () => cancelDiscordTask({ authorize, acknowledge }, attach, command);
  return { authorize, acknowledge, attach, cancel, execute, getTurnState };
}

test("Stop requires a complete and unique set of Discord and Eve coordinates", () => {
  expect(Result.isOk(decodeCancelRequestPayload(command))).toBe(true);
  for (const key of Object.keys(command)) {
    expect(Result.isError(decodeCancelRequestPayload({ ...command, [key]: undefined }))).toBe(true);
  }
  expect(Result.isError(decodeCancelRequestPayload({ ...command, session: "other" }))).toBe(true);
});

test("a held turn can accept the original requester's Stop without claiming settlement", async () => {
  expect(EXACT_TURN_CANCEL_SUPPORTED).toBe(true);
  const task = setup();
  const result = await task.execute();
  expect(task.attach.mock.calls).toEqual([[command.sessionId]]);
  expect(task.cancel.mock.calls).toEqual([[{ turnId: command.eveTurnId }]]);
  expect(task.acknowledge).toHaveBeenCalledWith(command, "accepted");
  expect(result).toEqual(Result.ok({ ok: true, status: "accepted" }));
});

test("retries recover receipts and refusals without touching Eve", async () => {
  const task = setup();
  for (const status of ["accepted", "busy", "stale", "no-active-turn", "unsupported"] as const) {
    task.authorize.mockResolvedValueOnce(status);
    expect(await task.execute()).toEqual(Result.ok({ ok: true, status }));
  }
  expect(task.attach).not.toHaveBeenCalled();
  expect(task.acknowledge).not.toHaveBeenCalled();
});

test("a reset or an answer entering Eve can still win during the snapshot read", async () => {
  const task = setup();
  for (const status of ["busy", "stale"] as const) {
    task.authorize.mockResolvedValueOnce("pending").mockResolvedValueOnce(status);
    expect(await task.execute()).toEqual(Result.ok({ ok: true, status }));
  }
  expect(task.cancel).not.toHaveBeenCalled();
  expect(task.acknowledge).not.toHaveBeenCalled();
});

test("an idle, replaced, truncated, or foreign turn cannot receive Stop", async () => {
  const task = setup();
  const untrustedTurns: ActiveTurnSnapshot[] = [
    { ...turn, turnId: "newer" },
    { ...turn, truncated: true },
    { ...turn, caller: { type: "user", id: "other" } },
    { ...turn, caller: { type: "user", id: command.principal.userId, issuer: "another-provider" } },
    { ...turn, caller: { type: "app", id: command.principal.userId } },
    { status: "running", turnId: command.eveTurnId },
  ];
  for (const snapshot of untrustedTurns) {
    task.getTurnState.mockResolvedValueOnce(snapshot);
    expect(await task.execute()).toEqual(Result.ok({ ok: true, status: "stale" }));
  }
  task.getTurnState.mockResolvedValueOnce({ status: "idle" });
  expect(await task.execute()).toEqual(Result.ok({ ok: true, status: "no-active-turn" }));
  expect(task.cancel).not.toHaveBeenCalled();
  expect(task.acknowledge).not.toHaveBeenCalled();
});

test("a retired session is final but a lost response remains recoverable", async () => {
  const task = setup();
  task.cancel.mockRejectedValueOnce(new SessionNotActiveError());
  expect(await task.execute()).toEqual(Result.ok({ ok: true, status: "no-active-turn" }));
  task.cancel.mockRejectedValueOnce(new SessionNotActiveError({ retryable: true }));
  expect(Result.isError(await task.execute())).toBe(true);
  task.cancel.mockRejectedValueOnce(new Error("lost HTTP response"));
  expect(Result.isError(await task.execute())).toBe(true);
  expect(task.acknowledge).not.toHaveBeenCalled();
});
