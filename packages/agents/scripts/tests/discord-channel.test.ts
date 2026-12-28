/** @fileoverview Exercise Discord turn ownership and text assembly without a live session. */

import { expect, test } from "bun:test";

import { DISCORD_IDS, UserRole } from "@repo/shared/discord";
import { Result } from "@repo/shared/result";
import { decodeRenderIntent } from "@repo/shared/wire";

import { authFor } from "../../agent/lib/discord/auth.ts";
import {
  appendStreamingMessage,
  beginDiscordTurn,
  canSteerTurn,
  completeStreamingMessage,
  initialDiscordState,
  terminalPresentation,
  visibleText,
} from "../../agent/lib/discord/state.ts";

const requester = {
  userId: "100000000000000001",
  username: "requester",
  nickname: "requester",
  memberRoles: [DISCORD_IDS.roles.ORGANIZER],
};

const target = {
  channelId: "100000000000000002",
  renderChannelId: "100000000000000003",
  threadId: "100000000000000003",
  messageId: "100000000000000004",
  dispatchId: "7f376bdc-4976-4747-a341-b89d1e2dee01",
};

test("steering only cancels identifiable work without outstanding human input", () => {
  const turnId = "turn-a";
  expect(canSteerTurn({ status: "idle" })).toBe(false);
  expect(canSteerTurn({ status: "running", turnId })).toBe(true);
  expect(canSteerTurn({ status: "running", turnId, truncated: true })).toBe(false);
  expect(canSteerTurn({ status: "paused", turnId })).toBe(false);
  expect(canSteerTurn({ status: "paused", turnId, waitingOn: ["tasks"] })).toBe(true);
  expect(canSteerTurn({ status: "paused", turnId, waitingOn: ["tasks", "approval"] })).toBe(false);
  expect(canSteerTurn({ status: "paused", turnId, waitingOn: ["question"] })).toBe(false);
  expect(canSteerTurn({ status: "running", turnId, waitingOn: ["sign_in"] })).toBe(false);
});

test("a confirmed cancellation keeps partial output and a visible status in the durable render", () => {
  const state = initialDiscordState();
  completeStreamingMessage(state, {
    partId: "first",
    kind: "text",
    phase: "narration",
    value: "Found the event.",
  });
  appendStreamingMessage(state, { partId: "reply", kind: "text", delta: "It starts at" });
  const intent = {
    dispatchId: target.dispatchId,
    continuationKey: target.threadId,
    messageId: target.messageId,
    sessionId: "session",
    eveTurnId: "turn",
    revision: 3,
    ...terminalPresentation(state, "cancelled"),
  };
  expect(intent.phase).toBe("cancelled");
  expect(intent.activity).toContain("Cancelled");
  expect(intent.text).toBe("Found the event.\n\nIt starts at");
  expect(decodeRenderIntent(intent)).toEqual(Result.ok(intent));
});

test("an empty cancellation still renders, and session failure takes precedence", () => {
  const state = initialDiscordState();
  expect(terminalPresentation(state, "cancelled").activity).toContain("Cancelled");
  expect(terminalPresentation(state, "completed")).toEqual({
    phase: "completed",
    activity: "",
    text: "",
  });
  const failed = terminalPresentation(state, "cancelled", {
    code: "SESSION_FAILED",
    message: "private error",
  });
  expect(failed).toEqual({ phase: "failed", activity: "", text: "" });
});

test("a second-party response preserves both identities and cannot retarget a replayed turn", () => {
  const state = initialDiscordState();
  beginDiscordTurn(state, "turn-a", authFor(requester, target));
  state.pendingInputRequestIds.push("approval");
  state.renderRevision = 3;
  const responder = {
    ...requester,
    userId: "100000000000000005",
    memberRoles: [DISCORD_IDS.roles.ADMIN],
  };
  const approval = authFor(responder, {
    channelId: target.channelId,
    threadId: target.threadId,
    inputRequestId: "approval",
    approvalRequester: requester,
  });
  expect(approval.principalId).toBe(responder.userId);
  expect(approval.attributes).toMatchObject({
    role: UserRole.Admin,
    memberRoles: responder.memberRoles,
    approvalRequesterId: requester.userId,
    approvalRequesterRole: UserRole.Organizer,
    approvalRequesterMemberRoles: requester.memberRoles,
    discordInputRequestId: "approval",
  });
  expect(approval.attributes).not.toHaveProperty("discordDispatchId");
  beginDiscordTurn(state, "turn-a", approval);
  expect(state).toMatchObject({
    requesterId: requester.userId,
    channelId: target.threadId,
    activeMessageId: target.messageId,
    activeDispatchId: target.dispatchId,
    renderRevision: 3,
    pendingInputRequestIds: ["approval"],
  });
});

test("a new dispatch replaces the previous thread, text and approval controls", () => {
  const state = initialDiscordState();
  beginDiscordTurn(state, "turn-a", authFor(requester, target));
  appendStreamingMessage(state, { kind: "text", partId: "old", delta: "previous message" });
  state.renderSettled = true;
  state.pendingInputRequestIds.push("old");
  state.renderAuthorizations.push({ id: "old", name: "test", recipientUserId: requester.userId });

  const next = {
    ...target,
    renderChannelId: target.channelId,
    threadId: undefined,
    messageId: "100000000000000006",
    dispatchId: "f4c17cb4-9f23-4088-8802-02120b853c81",
  };
  beginDiscordTurn(state, "turn-b", authFor(requester, next));
  expect(state.channelId).toBe(target.channelId);
  expect(state.threadId).toBeUndefined();
  expect(state.activeDispatchId).toBe(next.dispatchId);
  expect(state.activeMessageId).toBe(next.messageId);
  expect(state.renderSettled).toBe(false);
  expect(state.renderAuthorizations).toHaveLength(0);
  expect(state.pendingInputRequestIds).toHaveLength(0);
  expect(visibleText(state)).toBe("");
});

test("only text renders, and completed parts replace their previews exactly once", () => {
  const state = initialDiscordState();
  appendStreamingMessage(state, { partId: "hidden", kind: "reasoning", delta: "private" });
  appendStreamingMessage(state, { partId: "hidden", delta: " notes" });
  completeStreamingMessage(state, {
    partId: "hidden",
    phase: "narration",
    kind: "reasoning",
    value: "private notes",
  });
  appendStreamingMessage(state, { partId: "first", kind: "text", delta: "looking" });
  appendStreamingMessage(state, { partId: "first", delta: " now" });
  expect(visibleText(state)).toBe("looking now");
  for (const partId of ["first", "first", "second"]) {
    completeStreamingMessage(state, {
      partId,
      kind: "text",
      phase: "narration",
      value: "checking",
    });
  }
  appendStreamingMessage(state, { partId: "first", delta: " late delta" });
  completeStreamingMessage(state, { partId: "reply", kind: "text", phase: "reply", value: "done" });
  expect(visibleText(state)).toBe("checking\n\nchecking\n\ndone");
});
