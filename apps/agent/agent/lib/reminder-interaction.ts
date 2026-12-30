/** @fileoverview Bind a reminder to the exact text, timing, owner, room and live routine policy. */

import { Result } from "better-result";
import type { SessionInfo } from "eve/context";
import type { Interaction } from "eve/events";
import type {
  ApprovalRequest,
  ApprovalResponse,
  ApprovalResponseSession,
} from "eve/tools/approval";

import { discordAuth, recheckCapability } from "../../lib/access.ts";
import { actionStore, type ActionRequest } from "../../lib/actions.ts";
import { request } from "../../lib/approvals.ts";
import { database } from "../../lib/database.ts";
import { actionRisk } from "../../lib/policy.ts";
import {
  listReminders,
  nextReminder,
  reminderChange,
  reminderScope,
  saveReminder,
  type ReminderChange,
  type ReminderScope,
} from "../../lib/reminders.ts";
import type { Subject } from "../../lib/wire.ts";
import { effectScope } from "./effect-interaction.ts";
import { canResume, type PendingProposal } from "./interaction-policy.ts";

type Coordinates = Pick<
  ActionRequest,
  "sessionId" | "turnId" | "interactionId" | "callId" | "expiresAt"
>;

/** Authenticated channel coordinates come from Eve. The model can only supply the mutation. */
export function reminderRequest(
  scope: Subject,
  target: ReminderScope,
  change: ReminderChange,
  ids: Coordinates,
): ActionRequest {
  return {
    sessionId: ids.sessionId,
    turnId: ids.turnId,
    callId: ids.callId,
    interactionId: ids.interactionId,
    expiresAt: ids.expiresAt,
    principalId: scope.owner,
    destination: target.parent,
    provider: "reminders",
    tool: "reminder",
    risk: actionRisk("communication"),
    revision: change.action === "create" ? 0 : change.revision,
    args: {
      change,
      thread: scope.thread,
      source: scope.source,
      policyHash: target.policyHash,
      bot: target.bot,
    },
  };
}

/** Check both the conversation and the chosen delivery channel for the same requester. */
export function reminderCheck(scope: Subject, target: ReminderScope) {
  return async (actor: string) => {
    const current = reminderScope(scope.owner, target.parent);
    return (
      scope.organizer &&
      actor === scope.owner &&
      current?.bot === target.bot &&
      current.policyHash === target.policyHash &&
      (await recheckCapability(discordAuth(scope), "organization.write")) &&
      (scope.parent === target.parent ||
        recheckCapability(
          discordAuth({ ...scope, parent: target.parent, thread: target.parent }),
          "organization.write",
        ))
    );
  };
}

function details(schedule: Parameters<typeof nextReminder>[0], text: string) {
  const when =
    schedule.type === "once" ? schedule.runAt : schedule.cron + " (" + schedule.timezone + ")";
  return (
    when +
    (schedule.mode === "prompt"
      ? "\nGenerate a new message from this prompt at each run\n\n"
      : "\n\n") +
    text
  );
}

/** Only display an existing post from the requester's own latest, matching revision. */
async function reminderPrompt(target: ReminderScope, change: ReminderChange) {
  const room = " in parent channel " + target.parent + "?\n";
  if (change.action === "create")
    return "Schedule this post" + room + details(change.schedule, change.text);
  const db = database();
  if (!db) return "unavailable";
  const result = await Result.tryPromise(() => listReminders(db, target, Date.now(), change.id));
  if (Result.isError(result)) return "unavailable";
  const [current] = result.value;
  if (!current?.schedule || current.revision !== change.revision) return "closed";
  const previous =
    " reminder " +
    change.id +
    " revision " +
    change.revision +
    room +
    details(current.schedule, current.text);
  return change.action === "cancel"
    ? "Cancel" + previous
    : "Replace" + previous + "\n\nNew post\n" + details(change.schedule, change.text);
}

/** Recheck the original owner, content, revision and policy whenever Eve projects the approval. */
export async function reminderProposal(
  scope: Subject,
  entry: Interaction,
  sessionId: string,
  expiresAt: number,
): Promise<PendingProposal | "closed" | "unavailable"> {
  const store = actionStore();
  const change = reminderChange.safeParse(entry.call?.input).data;
  const target = reminderScope(scope.owner, change?.channelId ?? scope.parent);
  if (!scope.organizer || !target || entry.call?.name !== "reminder" || !change) return "closed";
  if (!store) return "unavailable";
  const input = reminderRequest(scope, target, change, {
    sessionId,
    turnId: entry.turnId,
    interactionId: entry.interactionId,
    callId: entry.call.callId,
    expiresAt,
  });
  const verify = reminderCheck(scope, target);
  const record = await store.propose(input, verify);
  if (Result.isError(record))
    return record.error.reason === "unavailable" ? "unavailable" : "closed";
  if (request.safeParse(input).data?.fingerprint !== record.value.fingerprint) return "closed";
  const text = record.value.status === "pending" ? await reminderPrompt(target, change) : "";
  if (text === "closed" || text === "unavailable") return text;
  return { record: record.value, input, check: verify, text };
}

/** Resuming a paused tool requires the matching persisted decision, including on a deny. */
export async function reminderDecision(
  session: ApprovalResponseSession,
  source: ApprovalRequest<unknown>,
  { principal: actor, decision }: ApprovalResponse,
) {
  const scope = effectScope({
    ...session,
    auth: { current: source.principal, initiator: session.initiator },
  });
  const store = actionStore();
  const change = reminderChange.safeParse(source.toolInput).data;
  const target = scope && reminderScope(scope.owner, change?.channelId ?? scope.parent);
  if (
    source.toolName !== "reminder" ||
    !scope ||
    !store ||
    !target ||
    !change ||
    actor.authenticator !== "discord" ||
    actor.principalType !== "user" ||
    actor.principalId !== scope.owner ||
    actor.attributes.organizer !== "true" ||
    actor.attributes.channelId !== scope.parent ||
    actor.attributes.threadId !== scope.thread ||
    actor.attributes.approvalInteraction !== source.interactionId
  )
    return false;
  const result = await store.read({
    sessionId: session.id,
    turnId: session.turn.id,
    callId: source.callId,
  });
  if (Result.isError(result)) return false;
  const record = result.value;
  return (
    record.interactionId === source.interactionId &&
    record.approverId === scope.owner &&
    (record.status === "denied") === (decision === "deny") &&
    canResume(record) &&
    request.safeParse(reminderRequest(scope, target, change, record)).data?.fingerprint ===
      record.fingerprint
  );
}

/** A recorded approval can reserve one change. Only its committed SQL revision is a receipt. */
export async function applyReminder(
  session: SessionInfo,
  callId: string,
  change: ReminderChange,
  signal: AbortSignal,
) {
  const failed = { status: "failed" } as const;
  const uncertain = { status: "unknown" } as const;
  const scope = effectScope(session);
  const store = actionStore();
  const db = database();
  const target = scope && reminderScope(scope.owner, change.channelId ?? scope.parent);
  if (!store || !db || !scope || !target || signal.aborted) return failed;
  const read = await store.read({ sessionId: session.id, turnId: session.turn.id, callId });
  if (Result.isError(read)) return uncertain;
  const input = reminderRequest(scope, target, change, read.value);
  const verify = reminderCheck(scope, target);
  if (read.value.status === "confirmed" && !(await verify(scope.owner))) return failed;
  const result = await store.dispatch(input, verify, async (id) => {
    const now = Date.now();
    if (signal.aborted || (change.action !== "cancel" && !nextReminder(change.schedule, now)))
      return failed;
    const saved = await saveReminder(db, target, change, id, now);
    if (!saved) return failed;
    return { status: "confirmed", providerReceipt: saved.id + ":" + saved.revision } as const;
  });
  if (
    Result.isError(result) ||
    result.value.status === "executing" ||
    result.value.status === "unknown"
  )
    return uncertain;
  if (result.value.status !== "confirmed" || !result.value.providerReceipt) return failed;
  return { status: "confirmed", providerReceipt: result.value.providerReceipt } as const;
}
