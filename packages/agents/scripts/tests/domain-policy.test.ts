import { expect, test } from "bun:test";

import { DISCORD_IDS, UserRole } from "@repo/shared/discord";
import { Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import type { SessionAuthContext } from "eve/context";

import { qualifiedName } from "../../agent/lib/catalog/names.ts";
import type { SecondPartyApprovalRecord } from "../../agent/lib/policy/approval-record.ts";
import { authorizeApproval } from "../../agent/lib/policy/approval.ts";
import { subagentDiscoverable } from "../../agent/lib/policy/discovery.ts";
import { decideCapability } from "../../agent/lib/policy/engine.ts";
import { requirePrincipal } from "../../agent/lib/policy/principal.ts";
import { resolveIntegrationSkills } from "../../agent/lib/policy/skill-catalog.ts";
import {
  CapabilityKind,
  Confirmation,
  PolicySource,
  RiskLevel,
} from "../../agent/lib/policy/types.ts";

const organizer = [DISCORD_IDS.roles.ORGANIZER];
const admin = [DISCORD_IDS.roles.ADMIN];

function discordUser(principalId: string, memberRoles: readonly string[]) {
  return {
    authenticator: "discord",
    principalType: "user",
    principalId,
    attributes: { memberRoles, source: PolicySource.Chat, role: UserRole.Admin },
  } satisfies SessionAuthContext;
}

const requester = discordUser("requester", admin);
const responder = discordUser("approver", admin);
const refreshed = {
  ...responder,
  attributes: {
    ...responder.attributes,
    approvalRequesterId: requester.principalId,
    approvalRequesterMemberRoles: organizer,
  },
};

const capability = {
  kind: CapabilityKind.Tool,
  name: "delete_event",
  risk: RiskLevel.Destructive,
  minRole: UserRole.Organizer,
} as const;

const call = {
  sessionId: "child-session",
  callId: "call",
  toolName: capability.name,
  domain: "events",
  capability: { ...capability, confirmation: Confirmation.SecondParty },
  requester,
  responder: refreshed,
};

const policy = {
  domain: call.domain,
  tool: call.toolName,
  risk: capability.risk,
  mode: Confirmation.SecondParty,
  requesterUserId: requester.principalId,
  minApproverRole: UserRole.Organizer,
} satisfies SecondPartyApprovalRecord;

async function readPolicy(sessionId: string, callId: string) {
  expect([sessionId, callId]).toEqual([call.sessionId, call.callId]);
  return Result.ok(policy);
}

test("Discord grants roles from fresh member role IDs alone", () => {
  const publicMember = discordUser("member", []);
  for (const user of [publicMember, { ...requester, attributes: { role: UserRole.Admin } }]) {
    expect(requirePrincipal(user)).toMatchObject({ value: { role: UserRole.Public } });
    expect(subagentDiscoverable(user, { ...capability, kind: CapabilityKind.Subagent })).toBe(
      false,
    );
    expect(
      subagentDiscoverable(user, {
        kind: CapabilityKind.Subagent,
        name: "commit-overflow",
        minRole: UserRole.Public,
        risk: RiskLevel.Read,
      }),
    ).toBe(true);
  }
  expect(Result.isError(requirePrincipal(undefined))).toBe(true);
});

test("a scheduled call cannot substitute for a required confirmation", () => {
  const scheduled = { userId: "owner", role: UserRole.Admin, source: PolicySource.Scheduled };
  for (const action of [capability, call.capability]) {
    expect(decideCapability(scheduled, action)).toMatchObject({
      value: { execute: false, approve: "deny", denial: "confirmation" },
    });
  }
  expect(decideCapability(scheduled, { ...capability, risk: RiskLevel.Read })).toMatchObject({
    value: { execute: true, approve: Confirmation.None },
  });
});

test("public Commit Overflow skills keep their instructions and respect both role checks", () => {
  const member = discordUser("member", []);
  const skill = {
    name: "saving",
    minRole: UserRole.Public,
    tools: ["save_post"],
    doc: "---\ndescription: Save a post\n---\nCheck ownership first.",
  };
  expect(resolveIntegrationSkills(member, [skill], UserRole.Public)).toMatchObject({
    saving: { description: "Save a post", content: "Check ownership first." },
  });
  expect(resolveIntegrationSkills(member, [skill], UserRole.Organizer)).toEqual({});
  expect(
    resolveIntegrationSkills(member, [{ ...skill, minRole: UserRole.Admin }], UserRole.Public),
  ).toEqual({});
});

test("a public caller can discover a tool but cannot execute it after exhausting the budget", () => {
  const member = { userId: "member", role: UserRole.Public, source: PolicySource.Chat };
  const read = { ...capability, minRole: UserRole.Public, risk: RiskLevel.Read };
  const result = decideCapability(member, read, { budget: { used: 100, limit: 100 } });
  expect(result).toMatchObject({
    value: { discover: true, execute: false, approve: "deny", denial: "budget" },
  });
});

test("self approval requires the same Discord user and current access", async () => {
  const self = { ...call, capability, responder: discordUser(requester.principalId, organizer) };
  expect(await authorizeApproval(self)).toMatchObject({
    value: { principal: { userId: requester.principalId, role: UserRole.Organizer } },
  });
  for (const other of [
    responder,
    discordUser(requester.principalId, []),
    { ...requester, authenticator: "other" },
  ]) {
    expect(Result.isError(await authorizeApproval({ ...self, responder: other }, readPolicy))).toBe(
      true,
    );
  }
});

test("second-party actions run as the requester with refreshed access and a distinct audit identity", async () => {
  expect(await authorizeApproval(call, readPolicy)).toMatchObject({
    value: {
      principal: { userId: requester.principalId, role: UserRole.Organizer },
      decidedBy: responder.principalId,
    },
  });
});

test("root and specialist approvals stay bound to the exact Eve operation", async () => {
  const direct = qualifiedName(call.domain, call.toolName);
  const root = { ...call, capability: { ...call.capability, name: direct }, toolName: direct };
  const stored = async () => Result.ok({ ...policy, tool: direct });
  expect(await authorizeApproval(root, stored)).toMatchObject({
    value: { decidedBy: responder.principalId },
  });
  expect(Result.isError(await authorizeApproval(call, stored))).toBe(true);
  expect(Result.isError(await authorizeApproval(root, readPolicy))).toBe(true);
  for (const name of [call.toolName, qualifiedName("discord", call.toolName), "eve__tool"]) {
    expect(Result.isError(await authorizeApproval({ ...root, toolName: name }, stored))).toBe(true);
  }
});

test("missing roles, a different requester, or a demotion on either side invalidate the approval", async () => {
  for (const other of [
    responder,
    { ...refreshed, principalId: requester.principalId },
    { ...refreshed, attributes: { ...refreshed.attributes, memberRoles: [] } },
    { ...refreshed, attributes: { ...refreshed.attributes, approvalRequesterId: "other" } },
    { ...refreshed, attributes: { ...refreshed.attributes, approvalRequesterMemberRoles: [] } },
  ]) {
    expect(Result.isError(await authorizeApproval({ ...call, responder: other }, readPolicy))).toBe(
      true,
    );
  }
});

test("missing, mismatched, and unavailable second-party records fail closed", async () => {
  expect(Result.isError(await authorizeApproval(call))).toBe(true);
  const mismatches: (SecondPartyApprovalRecord | undefined)[] = [
    undefined,
    { ...policy, domain: "different" },
    { ...policy, risk: RiskLevel.Read },
    { ...policy, tool: "different" },
    { ...policy, minApproverRole: UserRole.Admin },
    { ...policy, requesterUserId: "different" },
  ];
  for (const record of mismatches) {
    expect(Result.isError(await authorizeApproval(call, async () => Result.ok(record)))).toBe(true);
  }
  const outage = new Transient({ operation: "read approval", detail: "timeout" });
  expect(Result.isError(await authorizeApproval(call, async () => Result.err(outage)))).toBe(true);
});
