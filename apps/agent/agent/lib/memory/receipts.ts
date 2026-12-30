/** @fileoverview Provider history describes a past effect. It can never grant permission to repeat it. */

import type { Client, InStatement } from "@libsql/client";
import { Result } from "better-result";
import { calls, type CallObservation, type SessionView, type TurnObservation } from "eve/events";
import { json as jsonType } from "zod";

import { discordAuth, guildId, recheckCapability } from "../../../lib/access.ts";
import { ActionStore, type ActionRecord } from "../../../lib/actions.ts";
import { mayDecide, request, settlement } from "../../../lib/approvals.ts";
import { database } from "../../../lib/database.ts";
import { effect, effectRequest, type Effect } from "../../../lib/effects.ts";
import { memoryLimits } from "../../../lib/memory.ts";
import { capture, observation, observationInput } from "../../../lib/memory/capture.ts";
import { receiptId } from "../../../lib/memory/evidence.ts";
import { atomic, audience } from "../../../lib/memory/store.ts";
import { channelPolicy, discordId } from "../../../lib/policy.ts";
import type { Subject } from "../../../lib/wire.ts";
import { operationRequest } from "../providers/authorization.ts";
import { operations } from "../providers/catalog.ts";
import { redactProviderText } from "../providers/lib/policy/provider-redaction.ts";
import { remote } from "../providers/policy.ts";

const local = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Indiana/Indianapolis",
  dateStyle: "medium",
  timeStyle: "short",
});

/** Keep the original message, new topic, recipient and role out of the summary. */
function description(kind: Effect["kind"]) {
  switch (kind) {
    case "announce":
      return {
        fact: "Wack posted an approved Discord announcement",
        procedure:
          "For an organizer announcement, preview the exact text and channel, get the requester's approval, post with mentions suppressed and check the Discord message receipt.",
      };
    case "topic":
      return {
        fact: "Wack updated the organizer channel topic",
        procedure:
          "For a channel topic change, compare the old and proposed topics, obtain approval for that revision and verify the new topic on Discord.",
      };
    case "revoke":
    case "grant":
      return {
        fact:
          kind === "grant"
            ? "Wack granted an approved Discord role"
            : "Wack revoked a configured Discord role",
        procedure:
          "For a Discord role change, check the eligible role and recipient, obtain a separate organizer's approval and confirm the operation with Discord.",
      };
  }
}

function attested(record: ActionRecord, payload: Effect, scope: Subject) {
  if (
    record.status !== "confirmed" ||
    !record.approverId ||
    !mayDecide(record, record.approverId) ||
    request.safeParse(effectRequest(scope, payload, record)).data?.fingerprint !==
      record.fingerprint
  )
    return false;
  const receipt = record.providerReceipt;
  const prefix = payload.kind === "announce" ? "discord:message:" : "discord:audit:";
  if (receipt?.startsWith(prefix)) return discordId.safeParse(receipt.slice(prefix.length)).success;
  if (payload.kind === "announce") return false;
  if (payload.kind === "topic")
    return receipt === ["discord", "topic", scope.parent, record.id].join(":");
  return (
    receipt === ["discord", payload.kind, payload.memberId, payload.roleId, record.id].join(":")
  );
}

function statements(
  scope: Subject,
  channel: string,
  record: ActionRecord,
  kind: "procedure" | "fact",
  content: string,
): InStatement[] {
  const id = crypto.randomUUID();
  const project = channelPolicy(scope.parent).memory === "project";
  const at = record.updatedAt;
  const expires = at + memoryLimits.reviewMs;
  return [
    {
      sql: `INSERT INTO memories
        (id,guild_id,parent_id,thread_id,owner_id,organizer,scope_type,scope_id,kind,content,status,created_at,updated_at,expires_at,expires_on,admission_key)
        VALUES (?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,admission_key) DO NOTHING`,
      args: [
        id,
        guildId,
        scope.parent,
        scope.thread,
        scope.owner,
        project ? "project" : "organizers",
        project ? scope.thread : guildId,
        kind,
        content,
        kind === "fact" ? "verified" : "candidate",
        at,
        at,
        expires,
        expires,
        ["receipt", record.id, kind].join(":"),
      ],
    },
    {
      sql: `INSERT INTO memory_evidence(memory_id,source_type,source_id,source_scope,scope_id,channel_id,author_id,recorded_at)
          SELECT id,'discord',?,scope_type,scope_id,?,owner_id,created_at FROM memories WHERE id=?
          UNION ALL
          SELECT id,'receipt',?,scope_type,scope_id,thread_id,owner_id,created_at FROM memories WHERE id=?`,
      args: [scope.source, channel, id, receiptId(record), id],
    },
  ];
}

/** Retain the human rationale for review, excluding credentials, addresses and raw provider data. */
function reviewable(intent: string) {
  const text = intent.trim().replace(/^<@!?\d+>\s*/u, "");
  if (
    text.length > 340 ||
    redactProviderText(text) !== text ||
    /https?:|@|[<>{}\x60]|\d{7,}|[a-z0-9_-]{32,}|\b(?:secret|password|token|ignore|keys?|private|personal|email|lol|jk)\b/iu.test(
      text,
    )
  )
    return "";
  return /\b(?:prepare|publish|onboard|synchronize|deploy|migrate|configure|restore|fix|automate|release|because|instead of|so (?:we|that)|to (?:avoid|fix|prevent|reduce|resolve)|from now on|every (?:week|month|friday)|for future)\b/iu.test(
    text,
  )
    ? text
    : "";
}

function procedureOrigin(scope: Subject, channel: string) {
  return channel === scope.parent && channelPolicy(scope.parent).memory === "review"
    ? { ...scope, thread: scope.parent }
    : scope;
}

/** The Eve call and durable action must agree. A repeated poll can neither replace nor renew a record. */
async function captureReceipt(
  db: Client,
  scope: Subject & { session: string },
  channel: string,
  call: CallObservation,
  intent = "",
) {
  if (call.name !== "organizer_action") {
    const provider = remote.get(call.name) ?? operations.get(call.name);
    if (
      !provider ||
      provider.spec.access.risk === "read" ||
      !scope.organizer ||
      !call.turnId ||
      call.parentCallId
    )
      return;
    const ids = { sessionId: scope.session, turnId: call.turnId, callId: call.callId };
    await atomic(db, async (tx) => {
      const stored = await new ActionStore(tx).read(ids);
      if (Result.isError(stored) || audience(scope) === "off") return false;
      const item = stored.value;
      if (
        item.status !== "confirmed" ||
        item.provider !== "integration" ||
        item.tool !== "integrations" ||
        !item.approverId ||
        !mayDecide(item, item.approverId) ||
        item.principalId !== scope.owner ||
        item.destination !== scope.parent ||
        !item.providerReceipt?.startsWith(provider.domain + ":") ||
        item.updatedAt + memoryLimits.reviewMs <= Date.now()
      )
        return false;
      const args = jsonType().safeParse(provider.spec.input.safeParse(call.input).data);
      if (
        !args.success ||
        request.safeParse(operationRequest(provider, scope, args.data, item)).data?.fingerprint !==
          item.fingerprint
      )
        return false;
      const goal = reviewable(intent);
      if (!goal) return false;
      const [, stage, proof] = item.providerReceipt.split(":");
      if (!proof || !stage || !["accepted", "created", "delivered", "applied"].includes(stage))
        return false;
      const note = [
        provider.domain,
        provider.name.replaceAll("_", " "),
        stage,
        "for this request —",
        goal,
      ].join(" ");
      if (note.length > memoryLimits.content) return false;
      const origin = procedureOrigin(scope, channel);
      await tx.batch(statements(origin, channel, item, "procedure", note));
      return true;
    });
    return;
  }
  const payload = effect.safeParse(call.input).data;
  const result = settlement.safeParse(call.output).data;
  if (
    !scope.organizer ||
    !payload ||
    !call.turnId ||
    call.parentCallId ||
    result?.status !== "confirmed"
  )
    return;
  const ids = { sessionId: scope.session, turnId: call.turnId, callId: call.callId };
  await atomic(db, async (tx) => {
    const action = await new ActionStore(tx).read(ids);
    if (Result.isError(action) || audience(scope) === "off") return false;
    const record = action.value;
    const now = Date.now();
    if (
      record.updatedAt > now ||
      record.updatedAt + memoryLimits.reviewMs <= now ||
      record.providerReceipt !== result.providerReceipt ||
      !attested(record, payload, scope)
    )
      return false;
    const { fact, procedure } = description(payload.kind);
    const dated = fact + " on " + local.format(record.updatedAt) + " Indianapolis time.";
    await tx.batch([
      ...statements(scope, channel, record, "fact", dated),
      ...statements(
        scope,
        channel,
        record,
        "procedure",
        [procedure, reviewable(intent)].filter(Boolean).join(" ").slice(0, memoryLimits.content),
      ),
    ]);
    return true;
  });
}

/** Grouped fragments lack a single source that can prove the claim or retract it after an edit. */
export async function captureTurn(
  op: Subject & { session: string },
  task: TurnObservation,
  outcome: string,
  view: SessionView,
  services?: { db: Client; recheck: typeof recheckCapability },
) {
  const note = observationInput.safeParse({
    request: task.metadata?.request,
    channel: task.metadata?.channel,
    outcome,
  }).data;
  if (
    task.status !== "settled" ||
    task.outcome !== "completed" ||
    task.metadata?.source !== op.source ||
    !discordId.safeParse(op.source).success ||
    !note ||
    (note.channel !== op.parent && note.channel !== op.thread) ||
    audience(op) === "off"
  )
    return;
  const explicit = observation(note.request) !== "discard";
  const operations = op.organizer
    ? calls(view, { turnId: task.turnId, kind: "tool" })
        .filter(
          (call) =>
            call.state === "completed" &&
            call.outcome === "completed" &&
            !call.error &&
            !call.parentCallId,
        )
        .slice(0, memoryLimits.items)
    : [];
  if (!explicit && !operations.length) return;
  const db = services?.db ?? database();
  const check = services?.recheck ?? recheckCapability;
  if (!db || !(await check(discordAuth(op), "memory.propose"))) return;
  if (explicit) await capture(op, note, db);
  for (const call of operations) await captureReceipt(db, op, note.channel, call, note.request);
}
