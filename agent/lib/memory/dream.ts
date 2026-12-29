/** @fileoverview Plan outside the transaction. Re-read all referenced revisions before accepting a single operation. */
import type { Client, InStatement, Transaction } from "@libsql/client";
import { Result } from "better-result";
import { z } from "zod";

import { guildId } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import {
  dreamOperation,
  memoryLimits,
  type DreamInput,
  type DreamOperation,
  type SourceCheck,
} from "../../../shared/memory.ts";
import { policySettings, channelPolicy } from "../../../shared/policy.ts";
import { scheduledSourceCheck } from "./discord.ts";
import { checkEvidence } from "./evidence.ts";
import {
  atomic,
  backed,
  eligible,
  expire,
  project,
  organizationNote,
  organizational,
  row,
  sharedProject,
  type MemoryRow,
} from "./store.ts";

type Planner = (input: DreamInput) => Promise<DreamOperation[]>;
const operations = z.array(dreamOperation).min(1).max(memoryLimits.candidates);

function sameRoom(anchor: MemoryRow, item: MemoryRow) {
  if (
    (anchor.kind === "commitment" || item.kind === "commitment") &&
    (anchor.kind !== item.kind || anchor.owner_id !== item.owner_id)
  )
    return false;
  if (organizational(anchor) && organizational(item)) return true;
  return (
    anchor.parent_id === item.parent_id &&
    (anchor.thread_id === item.thread_id || sharedProject(anchor)) &&
    anchor.scope_type === item.scope_type &&
    anchor.scope_id === item.scope_id &&
    anchor.organizer === item.organizer
  );
}

function enabled() {
  const config = policySettings.safeParse(process.env).data;
  if (!config) return [];
  const ids = config.DISCORD_CHANNEL_IDS.includes("*")
    ? Object.keys(config.WACK_CHANNEL_POLICY ?? {})
    : config.DISCORD_CHANNEL_IDS;
  return ids.filter((id) => {
    const policy = channelPolicy(id, config);
    return policy.memory !== "ephemeral" && policy.capabilities.includes("memory.propose");
  });
}

/** Queue one bounded batch, then drain each audience in a separate model call.
 * A failed or incomplete pass yields its place to older unattempted records.
 */
async function selectBatch(tx: Transaction, daily: boolean, parents: string[]) {
  const now = Date.now();
  const result = await tx.execute({
    sql: `SELECT m.*,q.queued_at,q.attempted_at FROM memories m LEFT JOIN memory_dream_queue q ON q.memory_id=m.id
      WHERE guild_id=? AND parent_id IN (${parents.map(() => "?").join(",")})
      AND status='candidate' AND ${backed}
      ORDER BY q.queued_at IS NULL OR q.attempted_at IS NOT NULL,coalesce(q.attempted_at,m.created_at),m.created_at,m.id LIMIT ?`,
    args: [guildId, ...parents, now, memoryLimits.candidates],
  });
  const schema = row.extend({ queued_at: z.int().nullable(), attempted_at: z.int().nullable() });
  const pending = z.array(schema).safeParse(result.rows).data ?? [];
  const queued = pending.filter((item) => item.queued_at && !item.attempted_at);
  // Drain earlier batches before retrying a room that yielded no usable evidence.
  const due =
    !queued.length && (daily || pending.length >= memoryLimits.candidates) ? pending : queued;
  const first = due.find(eligible);
  if (!due.length) return [];
  const selected = first ? due.filter((item) => sameRoom(first, item) && eligible(item)) : [];
  const marks = due.map((item) => {
    const attempted = selected.includes(item) || !eligible(item);
    return {
      sql: `INSERT INTO memory_dream_queue(memory_id,queued_at,attempted_at) VALUES(?,?,NULLIF(?,0))
        ON CONFLICT(memory_id) DO UPDATE SET queued_at=excluded.queued_at, attempted_at=excluded.attempted_at`,
      args: [item.id, now, attempted ? now : 0],
    };
  });
  await tx.batch(marks);
  return selected;
}

async function choose(db: Client, daily: boolean, parents: string[]) {
  let pending: MemoryRow[] = [];
  const ready = await atomic(db, async (tx) => {
    pending = await selectBatch(tx, daily, parents);
    return true;
  });
  const first = pending[0];
  if (!ready || !first) return [];
  const related = await db.execute({
    sql: `SELECT * FROM memories m WHERE guild_id=? AND ((parent_id=? AND (thread_id=? OR ?=1)) OR (?=1 AND ${organizationNote})) AND scope_type=? AND scope_id=?
      AND status='verified' AND ${backed} ORDER BY updated_at DESC,id LIMIT ?`,
    args: [
      guildId,
      first.parent_id,
      first.thread_id,
      Number(sharedProject(first)),
      Number(organizational(first)),
      first.scope_type,
      first.scope_id,
      Date.now(),
      memoryLimits.existing,
    ],
  });
  const known = z.array(row).safeParse(related.rows).data ?? [];
  return [...pending, ...known].filter((item) => sameRoom(first, item) && eligible(item));
}

function references(op: DreamOperation) {
  switch (op.kind) {
    case "review":
    case "discard":
      return [op.candidateId];
    case "merge":
      return [...op.sourceIds, op.targetId];
    case "propose":
      return op.sourceIds;
    case "supersede":
      return [op.replacementId, op.oldId];
  }
}

function compatible(records: MemoryRow[], synthesis: boolean) {
  const anchor = records[0];
  if (!anchor || anchor.status !== "candidate") return false;
  return records.every(
    (item) =>
      sameRoom(anchor, item) &&
      eligible(item) &&
      (item.kind === anchor.kind ||
        (synthesis && organizational(anchor) && organizational(item))) &&
      (item.kind !== "commitment" || item.owner_id === anchor.owner_id),
  );
}

/** An old plan cannot commit after moderation, expiry or a competing consolidation. */
async function pinned(tx: Transaction, prior: MemoryRow[], ids: string[]) {
  if (!ids.length || new Set(ids).size !== ids.length) return [];
  const fresh = await tx.execute({
    sql: `SELECT * FROM memories m WHERE guild_id=? AND ${backed} AND id IN (${ids.map(() => "?").join(",")})`,
    args: [guildId, Date.now(), ...ids],
  });
  const live = z.array(row).safeParse(fresh.rows).data ?? [];
  if (
    live.length !== ids.length ||
    !live.every((item) =>
      prior.some(
        (previous) =>
          previous.id === item.id &&
          previous.revision === item.revision &&
          previous.status === item.status &&
          previous.kind === item.kind &&
          previous.content === item.content &&
          previous.owner_id === item.owner_id &&
          previous.thread_id === item.thread_id &&
          previous.expires_at === item.expires_at &&
          previous.expires_on === item.expires_on &&
          previous.parent_id === item.parent_id &&
          sameRoom(previous, item),
      ),
    )
  )
    return [];
  return live;
}

function copyEvidence(target: string, sourceIds: string[]): InStatement[] {
  const ids = sourceIds.map(() => "?").join(",");
  return [
    {
      sql: `INSERT OR IGNORE INTO memory_evidence
      (memory_id,source_type,source_id,source_scope,scope_id,channel_id,author_id,recorded_at)
      SELECT ?,source_type,source_id,source_scope,scope_id,channel_id,author_id,recorded_at
      FROM memory_evidence WHERE memory_id IN (${ids})`,
      args: [target, ...sourceIds],
    },
    {
      sql: `UPDATE memories SET status='merged',content='[removed]',revision=revision+1,updated_at=? WHERE id IN (${ids})`,
      args: [Date.now(), ...sourceIds],
    },
  ];
}

function deadline(records: MemoryRow[]) {
  const limits = records.flatMap((entry) => (entry.expires_on ? [entry.expires_on] : []));
  return limits.length ? Math.min(...limits) : 0;
}

function synthesize(note: MemoryRow, content: string, sources: MemoryRow[]) {
  const now = Date.now();
  const id = crypto.randomUUID();
  const expires = Math.min(...sources.map((item) => item.expires_at ?? now));
  if (expires <= now || note.kind === "preference" || note.kind === "commitment") return [];
  return [
    {
      sql: `INSERT INTO memories (id,guild_id,parent_id,thread_id,owner_id,organizer,kind,scope_type,scope_id,
      content,status,created_at,updated_at,expires_at,expires_on,admission_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,'review',?,?,?,NULLIF(?,0),?)`,
      args: [
        id,
        guildId,
        note.parent_id,
        note.thread_id,
        note.owner_id,
        note.organizer,
        sources.some((item) => item.kind === "procedure") ? "procedure" : note.kind,
        note.scope_type,
        note.scope_id,
        content,
        now,
        now,
        expires,
        deadline(sources),
        "dream:" + id,
      ],
    },
    ...copyEvidence(
      id,
      sources.map((entry) => entry.id),
    ),
  ];
}

function writes(op: DreamOperation, live: MemoryRow[]): InStatement[] {
  const ids = references(op);
  const records = ids.flatMap((id) => live.filter((item) => item.id === id));
  const first = records[0];
  const last = records.at(-1);
  if (
    !first ||
    !last ||
    records.length !== ids.length ||
    !compatible(records, op.kind === "propose")
  )
    return [];
  const now = Date.now();
  const end = deadline(records);
  switch (op.kind) {
    case "review":
    case "discard":
      return [
        {
          sql: "UPDATE memories SET status=?, content=CASE WHEN ?='discard' THEN '[removed]' ELSE content END,revision=revision+1,updated_at=? WHERE id=?",
          args: [op.kind === "review" ? "review" : "discarded", op.kind, now, first.id],
        },
      ];
    case "supersede":
      if (last.status !== "verified" || first.content === last.content) return [];
      // The original remains verified until a person approves the exact replacement.
      return [
        {
          sql: `UPDATE memories SET status='review',replaces=?,replaces_revision=?,
          parent_id=?,thread_id=?,revision=revision+1,updated_at=? WHERE id=?`,
          args: [last.id, last.revision, last.parent_id, last.thread_id, now, first.id],
        },
      ];
    case "propose":
      if (!records.every((item) => item.status === "candidate")) return [];
      return synthesize(first, op.content, records);
    case "merge":
      if (
        !records
          .slice(0, -1)
          .every((item) => item.status === "candidate" && item.content === last.content)
      )
        return [];
      return [
        {
          sql: `UPDATE memories SET revision=revision+1,updated_at=?,expires_on=NULLIF(?,0),
            expires_at=CASE WHEN ?=0 THEN expires_at WHEN expires_at IS NULL THEN ? ELSE min(expires_at,?) END
            WHERE id=?`,
          args: [now, end, end, end, end, last.id],
        },
        ...copyEvidence(last.id, op.sourceIds),
      ];
  }
}

async function apply(tx: Transaction, prior: MemoryRow[], plan: DreamOperation[]) {
  const live = await pinned(tx, prior, plan.flatMap(references));
  if (!live.length) return false;
  const batch = plan.map((op) => writes(op, live));
  if (batch.some((group) => !group.length)) return false;
  const result = await tx.batch(batch.flat());
  if (result.some((entry) => !entry.rowsAffected && !entry.columns.length)) return false;
  const overflow = await tx.execute({
    sql: `SELECT 1 FROM memory_evidence e JOIN memories m ON m.id=e.memory_id
      WHERE m.guild_id=? AND m.status IN ('review','candidate','verified')
      GROUP BY e.memory_id HAVING count(*)>? OR
       max(e.source_type='receipt' AND NOT ${organizationNote} AND (e.channel_id<>m.thread_id OR e.author_id<>m.owner_id))=1 LIMIT 1`,
    args: [guildId, memoryLimits.sources],
  });
  return !overflow.rows.length;
}

/** One bounded model call for one audience. Failure leaves all proposed changes unapplied. */
export async function dream(
  plan: Planner,
  { daily, check }: { daily: boolean; check?: SourceCheck },
  db = database(),
) {
  const parents = enabled();
  if (!db || !parents.length) return false;
  const result = await Result.tryPromise(async () => {
    await expire(db);
    const pending = await choose(db, daily, parents);
    const selected = await checkEvidence(
      db,
      pending,
      check ?? scheduledSourceCheck(undefined, pending[0]?.parent_id),
      memoryLimits.candidates + memoryLimits.existing,
    );
    if (!selected.some((item) => item.status === "candidate")) return false;
    const rooms = [...new Set(selected.map((item) => item.thread_id))];
    const observation = (item: MemoryRow) => ({
      ...project(item),
      room: rooms.indexOf(item.thread_id) + 1,
      observed: new Date(item.created_at).toISOString().slice(0, 10),
    });
    const output = await plan({
      candidates: selected.filter((item) => item.status === "candidate").map(observation),
      existing: selected.filter((item) => item.status === "verified").map(observation),
    });
    const parsed = operations.safeParse(output);
    if (!parsed.success) return false;
    return atomic(db, (tx) => apply(tx, selected, parsed.data));
  });
  return Result.isOk(result) && result.value;
}
