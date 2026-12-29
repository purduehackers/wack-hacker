/** @fileoverview An organizer may inspect only their own action receipts in this Eve thread. */
import type { Client } from "@libsql/client";
import { Result } from "better-result";
import type { TurnObservation } from "eve/events";
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";

import {
  discordAuth,
  recheckCapability,
  sessionCapability,
  type DiscordReader,
} from "../../shared/access.ts";
import { database } from "../../shared/database.ts";
import { discordId } from "../../shared/policy.ts";
import { wireNull, type Audit, type Audited } from "../../shared/wire.ts";
import { ActionStore } from "../lib/actions.ts";
import { action, type ActionRecord } from "../lib/approvals.ts";
import { workspaceConfig } from "../lib/sandbox/access.ts";

const toolName = z.enum(["organizer_action", "reminder", "review_memory", "integrations"]);
const filters = z.strictObject({
  tool_name: toolName.optional(),
  decision: action.shape.status.optional(),
  limit: z.int().min(1).max(25).optional(),
});
const entry = z.object({
  id: action.shape.id,
  tool: toolName,
  risk: action.shape.risk,
  status: action.shape.status,
  updatedAt: action.shape.updatedAt
    .max(8_640_000_000_000_000)
    .transform((at) => new Date(at).toISOString()),
  decidedBy: z.enum(["requester", "second organizer", "none"]),
});
const unavailable = { error: "I couldn't verify your action log for this private thread." };
type Session = DynamicContext["session"];
const coordinates = z.object({
  owner: discordId,
  sessionId: action.shape.sessionId,
  parent: discordId,
  thread: discordId,
});

function scope(session: Session) {
  const { current } = session.auth;
  const allowed =
    current &&
    !session.parent &&
    !session.schedule &&
    current.attributes.organizer === "true" &&
    current.attributes.channelId !== current.attributes.threadId &&
    sessionCapability(session.auth, "organization.read");
  return coordinates.safeParse(
    allowed && {
      owner: current.principalId,
      sessionId: session.id,
      parent: current.attributes.channelId,
      thread: current.attributes.threadId,
    },
  ).data;
}

/** Discord effects and reminders target the parent. Their originating Eve session must also match. */
async function logRows(
  session: Session,
  input: unknown,
  signal: AbortSignal,
  { db, read }: { db: Client | undefined; read: DiscordReader | undefined },
  turn?: string,
) {
  const caller = scope(session);
  const query = filters.safeParse(input).data;
  if (!db || !caller || !query) return unavailable;
  const allowed = async () => {
    if (
      signal.aborted ||
      !(await recheckCapability(session.auth.current, "organization.read", read))
    )
      return false;
    const live = scope(session);
    return (
      !signal.aborted &&
      live?.owner === caller.owner &&
      live.sessionId === caller.sessionId &&
      live.thread === caller.thread &&
      live.parent === caller.parent
    );
  };
  if (!(await allowed())) return unavailable;
  const result = await Result.tryPromise(() =>
    db.execute({
      sql: `SELECT id, tool, risk, status, updated_at AS updatedAt,
          CASE WHEN approver_id IS NULL THEN 'none' WHEN approver_id = principal_id
          THEN 'requester' ELSE 'second organizer' END AS decidedBy
        FROM action_records
        WHERE principal_id=? AND session_id=? AND turn_id=coalesce(?,turn_id)
          AND ((provider='memory' AND tool='review_memory' AND destination=?)
            OR ((provider='discord' AND tool='organizer_action' OR provider='integration' AND tool='integrations') AND destination=?)
            OR (provider='reminders' AND tool='reminder' AND destination=?))
          AND tool=coalesce(?,tool) AND status=coalesce(?,status)
        ORDER BY updated_at DESC, id DESC LIMIT ?`,
      args: [
        caller.owner,
        caller.sessionId,
        turn ?? wireNull,
        caller.thread,
        caller.parent,
        caller.parent,
        query.tool_name ?? wireNull,
        query.decision ?? wireNull,
        query.limit ?? 10,
      ],
    }),
  );
  if (Result.isError(result) || !(await allowed())) return unavailable;
  const rows = z
    .array(entry)
    .max(query.limit ?? 10)
    .safeParse(result.value.rows).data;
  return rows ? { actions: rows } : unavailable;
}

/** The model sees no provider receipts, database IDs, credentials or exact arguments. */
export async function queryAuditLog(
  session: Session,
  input: unknown,
  signal: AbortSignal,
  db: Client | undefined = database(),
  read?: DiscordReader,
) {
  const log = await logRows(session, input, signal, { db, read });
  if (!("actions" in log)) return unavailable;
  return {
    actions: log.actions.map(({ tool, risk, status, updatedAt, decidedBy }) => ({
      tool,
      risk,
      status,
      updatedAt,
      decidedBy,
    })),
  };
}

/** Validate receipt formats against the same provider that dispatched the approved action. */
function effect(record: ActionRecord): Audited["effect"] | "unknown" {
  const { providerReceipt, id, destination, risk } = record;
  if (
    !providerReceipt ||
    record.status !== "confirmed" ||
    record.provider !== "discord" ||
    record.tool !== "organizer_action"
  )
    return "unknown";
  const parts = providerReceipt.split(":");
  if (parts[0] !== "discord") return "unknown";
  const audit = parts.length === 3 && parts[1] === "audit" && discordId.safeParse(parts[2]).success;
  if (
    risk === "communication" &&
    parts.length === 3 &&
    parts[1] === "message" &&
    discordId.safeParse(parts[2]).success
  )
    return "announce";
  if (risk === "write" && (audit || providerReceipt === "discord:topic:" + destination + ":" + id))
    return "topic";
  const grant =
    parts.length === 5 &&
    (parts[1] === "grant" || parts[1] === "revoke") &&
    discordId.safeParse(parts[2]).success &&
    discordId.safeParse(parts[3]).success &&
    parts[4] === id;
  if (risk === "high-impact" && (audit || grant)) return parts[1] === "revoke" ? "revoke" : "grant";
  return "unknown";
}

/** This is the read-only control path. Never let a model select another source or turn. */
export async function auditTurn(
  op: Audit,
  {
    sessionId,
    tasks,
  }: { sessionId: string; tasks: readonly Pick<TurnObservation, "turnId" | "metadata">[] },
  signal: AbortSignal,
  db: Client | undefined = database(),
  read?: DiscordReader,
) {
  const rejected = { kind: "rejected" as const };
  const matches = tasks.filter((task) => task.metadata?.source === op.source);
  const turnId = matches[0]?.turnId;
  if (!db || op.actor !== op.owner || !op.organizer || !turnId || matches.length !== 1)
    return rejected;
  const current = discordAuth(op);
  const session = { id: sessionId, auth: { current, initiator: current } };
  const log = await logRows(session, { limit: 2 }, signal, { db, read }, turnId);
  if (!("actions" in log) || log.actions.length !== 1) return rejected;
  const row = log.actions[0];
  if (!row || row.status !== "confirmed") return rejected;
  const result = await new ActionStore(db).read(row.id);
  if (Result.isError(result)) return rejected;
  const record = result.value;
  if (
    record.sessionId !== sessionId ||
    record.turnId !== turnId ||
    record.principalId !== op.owner ||
    record.destination !== op.parent ||
    !(await recheckCapability(current, "organization.read", read)) ||
    signal.aborted
  )
    return rejected;
  const confirmed = effect(record);
  return confirmed === "unknown"
    ? rejected
    : { kind: "audit" as const, source: op.source, effect: confirmed };
}

const audit = defineTool({
  annotations: { readOnlyHint: true },
  description:
    "Read the requesting organizer's own action decisions in this private thread, newest update first. Only confirmed records have receipts. A confirmed reminder means the schedule changed. It does not prove a post went out. Never repeat an unknown action.",
  inputSchema: filters,
  execute(input, ctx) {
    return queryAuditLog(ctx.session, input, ctx.abortSignal);
  },
});

export default defineDynamic(({ session }) =>
  scope(session) && workspaceConfig().success && process.env.DISCORD_BOT_TOKEN?.trim()
    ? audit
    : wireNull,
);
