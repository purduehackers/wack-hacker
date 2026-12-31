/** @fileoverview Replay Verdex role changes and ownership checks against the resource model. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { via } from "@wack/verification/check.ts";

import {
  editRequest,
  operationFacts,
  operationRequest,
} from "../agent/lib/providers/authorization.ts";
import { permission } from "../agent/lib/providers/catalog.ts";
import { finishWrite } from "../agent/lib/providers/connection.ts";
import { discordDestination } from "../agent/lib/providers/discord.ts";
import { remote } from "../agent/lib/providers/policy.ts";
import { ActionStore } from "../lib/actions.ts";
import { checkEffect, effectRequest } from "../lib/effects.ts";
import { decide, effectiveCapabilities } from "../lib/policy.ts";
import type { Subject } from "../lib/wire.ts";

export const coverage = [
  "allowed",
  "approval",
  "denied",
  "denied",
  "denied",
  "allowed",
  "allowed",
  "denied",
  "denied",
  "executed",
  "executed",
  "denied",
  "confirmed",
  "confirmed",
  "confirmed",
  "denied",
];
export const requiredSteps = [
  "Move Check",
  "Revoke Check",
  "Move Execute",
  "Move Revoke Execute",
  "Move Execute Confirm",
];
export const witnesses = {
  owner: "Check",
  routine: "Check",
  admin: "Check",
  role: "Check",
  channel: "Move Check",
  "stale-write": "Execute",
  "write-room": "Move Execute",
  "lost-receipt": "Move Execute Confirm",
};

function trace(
  role: "admin" | "organizer" | "member",
  scope: "public" | "team" | "personal" | "admin",
  owner: boolean,
  change?: "Move" | "Revoke",
) {
  const before = { phase: "start", role, scope, owner, moved: false };
  const actor = change === "Revoke" ? "member" : role;
  const current = { ...before, role: actor, moved: change === "Move" };
  const resource = scope === "public" ? "public.read" : "organization.read";
  if (scope === "team") {
    for (const name of ["Domain-Search", "Email-Finder", "Email-Verifier", "Email-Count"]) {
      const op = remote.get("hunter__" + name);
      assert.ok(op);
      const facts = operationFacts(op, {});
      assert.equal(permission(op), resource);
      assert.equal(facts.resource, scope);
      assert.equal(facts.effect, "read");
      assert.equal(
        decide(actor, facts.resource, facts.effect),
        actor === "member" ? "deny" : "allow",
      );
    }
  }
  const grants = effectiveCapabilities({
    principal: { kind: "member", userId: "810000000000000001" },
    organizer: actor !== "member",
    workflow: [resource],
    provider: [resource],
  });
  const decision =
    scope === "public" || scope === "team"
      ? owner && grants.includes(resource)
        ? "allow"
        : "deny"
      : decide(actor, scope, scope === "admin" ? "membership" : "read", owner);
  const phase = decision === "deny" ? "denied" : decision === "allow" ? "allowed" : "approval";
  const after = { ...current, phase };
  return change ? via([before, current, after], change, "Check") : via([before, after], "Check");
}

async function editPath(store: ActionStore, scope: Subject, channelId: string, revoked: boolean) {
  const start = { phase: "start", scope: "team", owner: true, role: "organizer", moved: false };
  const here = { ...start, moved: true };
  const final = { ...here, role: revoked ? "member" : "organizer" };
  const call = { sessionId: "s", turnId: "t", callId: "c" };
  const op = remote.get("discord__add_reaction");
  assert.ok(op);

  const payload = { channel_id: channelId, message_id: scope.source, emoji: "👍" };
  const facts = operationFacts(op, payload);
  let actor: "member" | "organizer" = "organizer";
  const check = async (id: string) =>
    decide(actor, facts.resource, facts.effect, id === scope.owner) === "allow";
  const edit = await editRequest(store, op, scope, payload, { call, check });
  assert.ok(edit.isOk());
  actor = revoked ? "member" : "organizer";
  const result = await store.claim(edit.value, check);
  if (!("reserved" in result)) {
    assert.ok(revoked && result.isOk() && result.value.status === "invalidated");
    return via([start, here, final, { ...final, phase: "denied" }], "Move", "Revoke", "Execute");
  }
  assert.ok(!revoked);
  const { result: settled } = await finishWrite(store, call, op, { success: true }, payload);
  assert.ok(settled.isOk() && settled.value.status === "confirmed");
  return via(
    [start, here, { ...here, phase: "executed" }, { ...here, phase: "confirmed" }],
    "Move",
    "Execute",
    "Confirm",
  );
}

async function execute(
  moved: boolean,
  revoked: boolean,
  tool?: "edit_message" | "update_auto_mod_rule" | "add_reaction",
) {
  const db = createClient({ url: "file::memory:" });
  try {
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../../../migrations/0004_operations.sql")).text(),
    );
    const store = new ActionStore(db, () => 1);
    const parent = "810000000000000002";
    const scope = {
      owner: "810000000000000001",
      source: "810000000000000003",
      parent,
      thread: parent,
      organizer: true,
    };
    const effect = {
      kind: "announce",
      content: "Doors open.",
      channelId: moved ? "810000000000000004" : parent,
    } as const;
    const proposal = effectRequest(scope, effect, {
      sessionId: "s",
      turnId: "t",
      interactionId: "i",
      callId: "c",
      expiresAt: 30_000,
    });
    assert.equal(proposal.destination, effect.channelId);
    const start = { phase: "start", scope: "team", owner: true, role: "organizer", moved: false };
    const here = { ...start, moved };
    const final = { ...here, role: revoked ? "member" : "organizer" };
    if (tool === "add_reaction")
      return await editPath(new ActionStore(db), scope, effect.channelId, revoked);
    if (tool) {
      const op = remote.get("discord__" + tool);
      assert.ok(op);
      const target = { channel_id: effect.channelId };
      const actions = [{ metadata: target }];
      const input =
        tool === "edit_message"
          ? { ...target, message_id: scope.source, content: "Updated" }
          : { actions, rule_id: scope.source };
      assert.ok(discordDestination(scope, input));
      const facts = operationFacts(op, input);
      const permitted = async (actor: string) =>
        decide("organizer", facts.resource, facts.effect, actor === scope.owner) ===
        "ask_requester";
      const request = operationRequest(op, scope, input, proposal);
      assert.ok((await store.propose(request, permitted)).isOk());
      assert.ok((await store.decide(request, scope.owner, true, permitted)).isOk());
      assert.ok("reserved" in (await store.claim(request, permitted)));
      const body =
        tool === "edit_message"
          ? { message: { id: scope.source, ...target } }
          : { rule: { id: scope.source, actions } };
      const { value, result } = await finishWrite(store, request, op, body, input);
      assert.ok(value.isOk() && result.isOk() && result.value.providerReceipt);
      const dispatched = { ...here, phase: "executed" };
      return via(
        [start, here, dispatched, { ...here, phase: result.value.status }],
        "Move",
        "Execute",
        "Confirm",
      );
    }
    let role = here.role;
    const checked = new Set<string>();
    const check = (actor: string) =>
      checkEffect(scope, effect, actor, async (auth) => {
        assert.ok(auth);
        checked.add(String(auth.attributes.channelId));
        return role === "organizer" && auth.principalId === scope.owner;
      });
    assert.ok((await store.propose(proposal, check)).isOk());
    assert.ok((await store.decide(proposal, scope.owner, true, check)).isOk());
    role = final.role;
    checked.clear();
    let sends = 0;
    const result = await store.dispatch(proposal, check, async () => {
      sends++;
      return { status: "confirmed", providerReceipt: "message-1" };
    });
    assert.ok(result.isOk());
    assert.equal(result.value.status, revoked ? "invalidated" : "confirmed");
    if (sends) assert.deepEqual(checked, new Set([parent, effect.channelId]));
    const after = { ...final, phase: sends ? "executed" : "denied" };
    if (!moved) return via([start, after], "Execute");
    return revoked
      ? via([start, here, final, after], "Move", "Revoke", "Execute")
      : via([start, here, after], "Move", "Execute");
  } finally {
    db.close();
  }
}

/** Exercise all outcomes, including moving an active session and losing an administrator role. */
export async function paths() {
  return [
    trace("organizer", "team", true, "Move"),
    trace("admin", "admin", true),
    trace("admin", "personal", false),
    trace("admin", "admin", true, "Revoke"),
    trace("organizer", "admin", true),
    trace("member", "personal", true),
    trace("member", "public", true, "Move"),
    trace("member", "team", true, "Move"),
    trace("organizer", "team", true, "Revoke"),
    await execute(false, false),
    await execute(true, false),
    await execute(true, true),
    await execute(true, false, "edit_message"),
    await execute(true, false, "update_auto_mod_rule"),
    await execute(true, false, "add_reaction"),
    await execute(true, true, "add_reaction"),
  ];
}
