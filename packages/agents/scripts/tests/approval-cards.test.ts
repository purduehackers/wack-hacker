import { expect, test } from "bun:test";

import { Result } from "@repo/shared/result";
import { z } from "zod";

import { approvalPrompt } from "../../agent/lib/discord/approval-prompt.ts";
import { authFor } from "../../agent/lib/discord/auth.ts";
import { applyInputRequests } from "../../agent/lib/discord/input-requests.ts";
import { initialDiscordState } from "../../agent/lib/discord/state.ts";
import { proposalSchema, providerInput } from "../../agent/lib/policy/approval-copy.ts";
import { approvalScope } from "../../agent/lib/policy/approval-record.ts";
import { changeRole, roleMembers } from "../../agent/subagents/discord/lib/role-members.ts";
import { assign_role } from "../../agent/subagents/discord/lib/tool_defs/roles/assign_role.ts";

const members = Array.from({ length: 328 }, (_, index) =>
  String(1300000000000000000n + BigInt(index)),
);
const role = "1300000000000000999";
const input = {
  role_id: role,
  member_id: [...members, ...members.slice(0, 1)],
  approval_action: "Assign the **wrong** role to **74** members.",
  approval_subtext: "Some early **f26** grants may be missing.",
};

test("one call binds the exact set, and the provider never sees the display copy", async () => {
  const proposal = proposalSchema(assign_role).parse(input);
  const change = roleMembers.parse(providerInput(proposal));
  expect(change).toEqual({ role_id: role, member_id: input.member_id });
  expect(await approvalPrompt("assign_role", proposal)).toBe(
    `Allow Wack Hacker to assign the <@&${role}> role to **328** members?\n-# ${input.approval_subtext}`,
  );
  const seen = new Set<string>();
  const result = await changeRole(change, "put", {
    put: async (route) => {
      if (seen.has(route)) throw new Error("duplicate");
      seen.add(route);
      if (route.includes("/" + members[1] + "/")) throw new Error("member left");
    },
    delete: async () => {
      throw new Error("unexpected removal");
    },
  });
  expect(seen.size).toBe(328);
  expect(result).toMatchObject({
    success: false,
    requested: 328,
    succeeded: 327,
    failed: [members[1]],
  });
});

test("do not widen a one-member change to a conversation goal", async () => {
  const single = {
    ...input,
    member_id: members[0],
    approval_subtext: "This changes **328** members.",
  };
  expect(await approvalPrompt("remove_role", single)).toBe(
    `Allow Wack Hacker to remove the <@&${role}> role from <@${members[0]}>?`,
  );
  for (const ids of [[], ["bad"], [...members, ...members]])
    expect(roleMembers.safeParse({ role_id: role, member_id: ids }).success).toBe(false);
});

test("only gated tools ask for display copy and strict provider inputs stay strict", () => {
  const schema = z.strictObject({ id: z.string() });
  const spec = { input: schema, execute: async () => true, description: "example" };
  expect(proposalSchema({ ...spec, access: { risk: "read" } })).toBe(schema);
  expect(
    proposalSchema({ ...spec, access: { risk: "write", confirm: "self" } }).safeParse({
      id: "1",
      approval_action: "archive **the project**",
    }).success,
  ).toBe(true);
  expect(
    schema.safeParse(providerInput({ id: "valid", extra: "unexpected", approval_action: "wrong" }))
      .success,
  ).toBe(false);
});

test("the event record wins over a mistaken name and speculative email claims", async () => {
  const event = {
    id: 220,
    approval_action: "Publish **Something else**",
    approval_subtext: "Nobody gets an email.",
  };
  const lookup = async () => "Hack Night 7.8";
  expect(await approvalPrompt("publish_event", event, lookup)).toBe(
    "Allow Wack Hacker to publish **Hack Night 7.8**?",
  );
  const detail = "This detaches RSVPs and sent-email records.";
  expect(await approvalPrompt("delete_event", { ...event, approval_subtext: detail }, lookup)).toBe(
    `Allow Wack Hacker to permanently delete **Hack Night 7.8**?\n-# ${detail}`,
  );
});

test("values keep their case, and invalid or misleading prose is not published", async () => {
  expect(
    await approvalPrompt("schedule_task", {
      approval_action: "Schedule a reminder for **Friday at 7 PM**?",
      approval_subtext: "@everyone",
    }),
  ).toBe("Allow Wack Hacker to schedule a reminder for **Friday at 7 PM**?");
  const unsafe = {
    approval_action: "view **the issue**",
    approval_subtext: "[check here](https://example.org)",
    token: "private",
  };
  expect(await approvalPrompt("delete_issue", unsafe)).toBe("Allow Wack Hacker to delete issue?");
});

test("a proxied approval uses the same policy in the child, parent and click", async () => {
  const dispatchId = crypto.randomUUID();
  const requester = {
    userId: "1300000000000000001",
    username: "casey",
    nickname: "Casey",
    memberRoles: [],
  };
  const channelId = "1300000000000000002";
  const child = authFor(requester, { channelId, dispatchId });
  const answer = authFor(
    { ...requester, userId: "1300000000000000003" },
    { channelId, approvalDispatchId: dispatchId, inputRequestId: "request" },
  );
  const scope = approvalScope("child", child.attributes);
  expect(scope).toBe(dispatchId);
  expect(approvalScope("continuation", answer.attributes)).toBe(scope);
  expect(approvalScope("later", { discordDispatchId: crypto.randomUUID() })).not.toBe(scope);
  const state = initialDiscordState();
  await applyInputRequests({
    state,
    userId: requester.userId,
    policyScope: dispatchId,
    requests: [
      {
        kind: "tool-approval",
        requestId: "request",
        prompt: "legacy",
        action: {
          kind: "tool-call",
          toolName: "delete_repository",
          callId: "call",
          input: { approval_action: "delete **Example**", token: "sensitive" },
        },
      },
    ],
    approvalPolicies: {
      read: async (key, id) => {
        expect([key, id]).toEqual([scope, "call"]);
        return Result.ok({
          requesterUserId: requester.userId,
          mode: "second-party",
          minApproverRole: "admin",
          tool: "delete_repository",
          risk: "destructive",
        });
      },
    },
  });
  expect(state.renderInputRequests[0]).toMatchObject({
    approvalMode: "second-party",
    approverMinRole: "admin",
    prompt: "Allow Wack Hacker to delete **Example**?",
  });
  expect(JSON.stringify(state.renderInputRequests)).not.toContain("sensitive");
});
