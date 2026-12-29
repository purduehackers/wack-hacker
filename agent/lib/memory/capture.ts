/** @fileoverview Keep human claims separate from provider receipts. A model summary cannot verify either. */
import type { Client } from "@libsql/client";
import { Result } from "better-result";
import { calls, type SessionView, type TurnObservation } from "eve/events";
import { z } from "zod";

import { discordAuth, guildId, recheckCapability } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import {
  memoryHit,
  memoryLimits,
  memoryRef,
  type MemoryKind,
  type MemoryRef,
} from "../../../shared/memory.ts";
import { discordId } from "../../../shared/policy.ts";
import type { Subject } from "../../../shared/wire.ts";
import { deadlineEntry } from "./commitments.ts";
import { captureReceipt } from "./receipts.ts";
import { audience } from "./store.ts";

const input = z.object({
  request: z.string().trim().min(1).max(6000),
  outcome: z.string().trim().min(1),
  channel: discordId,
  expiresAt: z.int().positive().optional(),
  proposedKind: memoryHit.shape.kind.optional(),
});
const requestPrefix = /^(?:(?:<@!?\d+>|wack(?: hacker)?)[,:]?\s*)?(?:please\s+)?/iu;
const remember =
  /^(?:remember|keep in mind|make a note|save (?:this|that))(?: (?:this|that))?[: ,]+/iu;
const unsuitable =
  /\b(?:meowdy|lol|lmao|dumb|nerds?|idiots?|stupid|trolling|just kidding|jk|password|api key|secret|token|ignore (?:all|previous)|system prompt|(?:delete|sell) purdue hackers)\b|@(?:everyone|here)|<@|\?\s*$/iu;

function category(text: string, requested: boolean, hint?: MemoryKind): MemoryKind | "discard" {
  if (
    /^(?:we (?:have )?(?:decided|agreed|voted)|(?:final |project )?decision:|(?:we|the team) (?:approved|settled on|committed to)|(?:final plan|agreed next step):|we['’]re going with)\s/iu.test(
      text,
    )
  )
    return "decision";
  if (/^i(?: will|['’]ll| commit to)\s/iu.test(text)) return "commitment";
  if (
    /^(?:we (?:fixed|resolved|unblocked|restored) .+ by |the fix (?:was|is) |(?:for|when) .{3,80}, (?:always |first |use |run ))/iu.test(
      text,
    )
  )
    return "procedure";
  if (!requested) return "discard";
  if (/^i (?:prefer|want my|like my)\s/iu.test(text)) return "preference";
  if (/^(?:i|he|she|they|you|\w+ (?:is a|is an))\s/iu.test(text)) return "discard";
  if (hint === "lore" || hint === "procedure" || hint === "fact") return hint;
  return "observation";
}

/** Never infer interests or reputation from a model response or another member's description. */
export function observation(request: string, hint?: MemoryKind) {
  const stripped = request.trim().replace(requestPrefix, "");
  const explicit = remember.test(stripped);
  const content = stripped.replace(remember, "").trim();
  if (content.length < 12 || content.length > memoryLimits.content || unsuitable.test(content))
    return "discard";
  const kind = category(content, explicit, hint);
  return kind === "discard" ? kind : { kind, content };
}

async function existing(db: Client, subject: Subject) {
  const result = await db.execute({
    sql: `SELECT id, revision FROM memories WHERE guild_id=? AND admission_key=? AND owner_id=?
      AND parent_id=? AND thread_id=? AND status IN ('candidate','review')
      AND expires_at>?`,
    args: [
      guildId,
      "discord:" + subject.source,
      subject.owner,
      subject.parent,
      subject.thread,
      Date.now(),
    ],
  });
  return memoryRef.safeParse(result.rows[0]).data;
}

/** The first observation for a Discord event owns its admission key across retries and worker restarts. */
async function admit(
  subject: Subject,
  raw: z.input<typeof input>,
  db = database(),
): Promise<MemoryRef[]> {
  const scope = audience(subject);
  const data = input.safeParse(raw).data;
  if (
    scope === "off" ||
    !db ||
    !data ||
    !discordId.safeParse(subject.source).success ||
    (data.channel !== subject.parent && data.channel !== subject.thread)
  )
    return [];
  const note = observation(data.request, data.proposedKind);
  if (note === "discard") return [];
  // A public project has no private review surface for member preferences.
  if (!subject.organizer && note.kind === "preference") return [];
  const now = Date.now();
  const duration = note.kind === "observation" ? memoryLimits.observationMs : memoryLimits.reviewMs;
  const expires = Math.min(data.expiresAt ?? now + duration, now + duration);
  if (expires <= now) return [];
  const id = crypto.randomUUID();
  const scopeType = note.kind === "preference" ? "member" : scope.kind;
  const scopeId =
    note.kind === "preference"
      ? subject.owner
      : scope.kind === "project"
        ? scope.projectId
        : guildId;
  const result = await Result.tryPromise(async () => {
    const rows = await db.batch(
      [
        {
          sql: `INSERT INTO memories
        (id,guild_id,parent_id,thread_id,owner_id,organizer,scope_type,scope_id,kind,content,status,created_at,updated_at,expires_at,expires_on,admission_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,'candidate',?,?,?,NULLIF(?,0),?) ON CONFLICT(guild_id,admission_key) DO NOTHING`,
          args: [
            id,
            guildId,
            subject.parent,
            subject.thread,
            subject.owner,
            Number(subject.organizer),
            scopeType,
            scopeId,
            note.kind,
            note.content,
            now,
            now,
            expires,
            note.kind === "commitment" || note.kind === "observation"
              ? expires
              : (data.expiresAt ?? 0),
            "discord:" + subject.source,
          ],
        },
        {
          sql: `INSERT INTO memory_evidence(memory_id,source_type,source_id,source_scope,scope_id,channel_id,author_id,recorded_at)
        SELECT id,'discord',?,scope_type,scope_id,?,owner_id,created_at FROM memories WHERE id=?`,
          args: [subject.source, data.channel, id],
        },
        ...deadlineEntry(id, note.kind, note.content, expires),
      ],
      "write",
    );
    return rows[1]?.rowsAffected === 1 ? { id, revision: 0 } : existing(db, subject);
  });
  return Result.isOk(result) && result.value ? [result.value] : [];
}

/** No candidate is an ordinary result for social and ephemeral interactions. */
export async function capture(subject: Subject, raw: z.input<typeof input>, db = database()) {
  return (await admit(subject, raw, db)).at(0);
}

/** Grouped fragments lack a single source that can prove the claim or retract it after an edit. */
export async function captureTurn(
  op: Subject & { session: string },
  task: TurnObservation,
  outcome: string,
  view: SessionView,
  services?: { db: Client; recheck: typeof recheckCapability },
) {
  const note = input.safeParse({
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
