import { expect, test } from "bun:test";

import { RiskLevel } from "@repo/shared/db/enums";
import { UserRole } from "@repo/shared/discord";
import { InvalidInput } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import {
  type CallRequestedData,
  emptySessionView,
  foldEvents,
  type InteractionOpenedData,
} from "eve/events";

import { applyInputRequests } from "../../agent/lib/discord/input-requests.ts";
import { initialDiscordState } from "../../agent/lib/discord/state.ts";
import type {
  ApprovalPolicyStore,
  SecondPartyApprovalRecord,
} from "../../agent/lib/policy/approval-record.ts";

const userId = "100000000000000001";

const question: InteractionOpenedData = {
  interactionId: "question",
  subject: { turnId: "turn" },
  request: { kind: "question", prompt: "Which channel?", allowFreeform: true },
};

const approval: InteractionOpenedData = {
  interactionId: "approve",
  subject: { callId: "parent-call" },
  request: { kind: "approval", prompt: "Approve this action?", display: "confirmation" },
};

const relayed: InteractionOpenedData = {
  ...approval,
  origin: {
    sessionId: "child",
    interactionId: "child-approval",
    call: {
      callId: "child-call",
      name: "send_message",
      input: {
        content: "Hello",
        token: "secret",
        approval_action: "Send a message to **organizers**",
        approval_subtext: "This goes to the entire group.",
      },
    },
  },
};

const policy: SecondPartyApprovalRecord = {
  domain: "discord",
  requesterUserId: userId,
  mode: "second-party",
  minApproverRole: UserRole.Organizer,
  tool: "send_message",
  risk: RiskLevel.Write,
};

function setup(record?: SecondPartyApprovalRecord) {
  const state = initialDiscordState();
  const reads: [string, string][] = [];
  const approvalPolicies: Pick<ApprovalPolicyStore, "read"> = {
    async read(sessionId, callId) {
      reads.push([sessionId, callId]);
      return Result.ok(record);
    },
  };
  const view = foldEvents(emptySessionView(), [
    {
      type: "call.requested",
      scope: { turnId: "turn" },
      data: {
        callId: "parent-call",
        owner: { turnId: "turn" },
        capability: { kind: "tool", name: "schedule_task" },
        input: {
          description: "Send a reminder",
          schedule: { type: "once", runAt: "2027-01-01T00:00:00Z" },
          approval_action: "send a **reminder**",
          approval_subtext: "It will mention the room change.",
          details: [{ api_key: "secret" }],
        },
      } satisfies CallRequestedData,
      meta: { at: "2026-12-01T00:00:00Z", position: { line: 0, index: 0 }, endOfLine: true },
    },
  ]);
  function apply(...requests: InteractionOpenedData[]) {
    return applyInputRequests({
      state,
      requests,
      view,
      userId,
      sessionId: "parent",
      approvalPolicies,
    });
  }
  return { apply, state, reads };
}

test("a direct self-approval uses the agent proposal with the actual timestamp and no argument dump", async () => {
  const { apply, state, reads } = setup();
  expect(Result.isError(await apply(approval))).toBe(false);
  expect(reads).toEqual([["parent", "parent-call"]]);
  expect(state.renderInputRequests).toEqual([
    {
      requestId: "approve",
      recipientUserId: userId,
      prompt:
        "Allow Wack Hacker to send a **reminder** here?\n-# Runs once on <t:1798761600:f>. It will mention the room change.",
      kind: "tool-approval",
      display: "confirmation",
      toolName: "schedule_task",
    },
  ]);
});

test("a relayed approval reads the child policy and keeps the parent interaction ID", async () => {
  const { apply, state, reads } = setup(policy);
  expect(Result.isError(await apply(relayed))).toBe(false);
  expect(reads).toEqual([["child", "child-call"]]);
  expect(state.pendingInputRequestIds).toEqual(["approve"]);
  expect(state.renderInputRequests).toEqual([
    {
      requestId: "approve",
      recipientUserId: userId,
      prompt:
        "Allow Wack Hacker to send a message to **organizers**?\n-# This goes to the entire group.",
      kind: "tool-approval",
      display: "confirmation",
      toolName: "send_message",
      approvalMode: "second-party",
      approverMinRole: UserRole.Organizer,
    },
  ]);
});

test("a stale requester or tool invalidates the batch and preserves existing controls", async () => {
  for (const stale of [
    { ...policy, requesterUserId: "100000000000000002" },
    { ...policy, tool: "delete_message" },
  ]) {
    const { apply, state } = setup(stale);
    expect(Result.isError(await apply(question))).toBe(false);
    const before = structuredClone(state);
    const result = await apply({ ...question, interactionId: "another" }, relayed);
    expect(Result.isError(result) && InvalidInput.is(result.error)).toBe(true);
    expect(state).toEqual(before);
  }
});

test("a missing child call cannot fall back to the parent approval", async () => {
  const { apply, state, reads } = setup();
  const result = await apply({
    ...approval,
    origin: { sessionId: "child", interactionId: "child-approval" },
  });
  expect(Result.isError(result) && InvalidInput.is(result.error)).toBe(true);
  expect(reads).toHaveLength(0);
  expect(state.renderInputRequests).toHaveLength(0);
});

test("a required approval precedes an earlier question across events and retries", async () => {
  const { apply, state } = setup(policy);
  for (const event of [question, relayed, relayed]) {
    expect(Result.isError(await apply(event))).toBe(false);
  }
  expect(state.renderInputRequests.map(({ requestId }) => requestId)).toEqual([
    "approve",
    "question",
  ]);
  expect(state.pendingInputRequestIds).toEqual(["approve", "question"]);
});

test("a relayed role change uses the actual unique members and role, even if proposed copy disagrees", async () => {
  const { apply, state } = setup();
  const roleId = "100000000000000003";
  const result = await apply({
    ...approval,
    origin: {
      sessionId: "child",
      interactionId: "role-approval",
      call: {
        callId: "role-call",
        name: "discord__assign_role",
        input: {
          role_id: roleId,
          member_id: [userId, userId, "100000000000000002"],
          approval_action: "assign a different role to **328 members**",
        },
      },
    },
  });
  expect(Result.isOk(result)).toBe(true);
  expect(state.renderInputRequests[0]?.prompt).toBe(
    "Allow Wack Hacker to give the <@&100000000000000003> role to **2** members?",
  );
});
