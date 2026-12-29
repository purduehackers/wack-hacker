/** @fileoverview Keep human claims separate from provider receipts. A model summary cannot verify either. */
import type { Client } from "@libsql/client";
import { Result } from "better-result";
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
import { audience, organizerKnowledge } from "./store.ts";

export const observationInput = z.object({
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
  /\b(?:meowdy|dumb|nerds?|idiots?|stupid|trolling|just kidding|jk|password|api key|secret|token|ignore (?:all|previous)|system prompt|(?:delete|sell) purdue hackers)\b|@(?:everyone|here)|<@|\?\s*$/iu;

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
  if (hint === "decision" || hint === "procedure" || hint === "commitment") return hint;
  if (!requested) return "discard";
  if (/^i (?:prefer|want my|like my)\s/iu.test(text)) return "preference";
  if (/^(?:i|he|she|they|you|\w+ (?:is a|is an))\s/iu.test(text)) return "discard";
  if (hint === "lore" || hint === "fact") return hint;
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
  origin: Subject,
  raw: z.input<typeof observationInput>,
  db = database(),
): Promise<MemoryRef[]> {
  const data = observationInput.safeParse(raw).data;
  if (
    !db ||
    !data ||
    !discordId.safeParse(origin.source).success ||
    (data.channel !== origin.parent && data.channel !== origin.thread)
  )
    return [];
  const note = observation(data.request, data.proposedKind);
  if (note === "discard") return [];
  // Work can move into a new thread while the decision itself came from the parent.
  const subject =
    data.channel === origin.parent &&
    organizerKnowledge(origin) &&
    (note.kind === "decision" || note.kind === "procedure")
      ? { ...origin, thread: origin.parent }
      : origin;
  const scope = audience(subject);
  if (scope === "off") return [];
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

/** Only a single observation can belong to a message. */
export async function capture(
  subject: Subject,
  raw: z.input<typeof observationInput>,
  db = database(),
) {
  return (await admit(subject, raw, db)).at(0);
}

/** Direct, single-message decisions and fixes also occur in conversations that never start Eve. */
export async function captureReply(
  subject: Subject,
  request: string,
  outcome: string,
  proposedKind?: MemoryKind,
) {
  const note = observation(request, proposedKind);
  if (note === "discard" || audience(subject) === "off") return;
  if (await recheckCapability(discordAuth(subject), "memory.propose"))
    await capture(subject, { request, outcome, channel: subject.thread, proposedKind });
}
