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
import { channelIds, channelPolicy } from "../../../shared/policy.ts";
import { originalMessage } from "./discord.ts";
import { checkEvidence } from "./evidence.ts";
import { atomic, backed, expire, project, row, type MemoryRow } from "./store.ts";

type Planner = (input: DreamInput) => Promise<DreamOperation[]>;
const operations = z.array(dreamOperation).min(1).max(memoryLimits.candidates);

/** A schedule can narrow a configured audience. It has no member identity and cannot expand access. */
function eligible(item: MemoryRow) {
  const policy = channelPolicy(item.parent_id);
  const restricted = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "").data;
  if (
    !restricted ||
    policy.memory === "ephemeral" ||
    !policy.capabilities.includes("memory.propose") ||
    restricted.includes(item.parent_id) !== Boolean(item.organizer)
  )
    return false;
  if (item.scope_type === "member") return item.scope_id === item.owner_id;
  if (policy.memory === "project")
    return item.scope_type === "project" && item.scope_id === item.thread_id;
  return (
    item.scope_type === (item.organizer ? "organizers" : "public") && item.scope_id === guildId
  );
}

function sameRoom(anchor: MemoryRow, item: MemoryRow) {
  return (
    anchor.parent_id === item.parent_id &&
    anchor.thread_id === item.thread_id &&
    anchor.scope_type === item.scope_type &&
    anchor.scope_id === item.scope_id &&
    anchor.organizer === item.organizer
  );
}

function enabled() {
  const ids = channelIds.safeParse(process.env.DISCORD_CHANNEL_IDS).data ?? [];
  return ids.filter((id) => {
    const policy = channelPolicy(id);
    return policy.memory !== "ephemeral" && policy.capabilities.includes("memory.propose");
  });
}

async function choose(db: Client, daily: boolean, parents: string[]) {
  const result = await db.execute({
    sql: `SELECT * FROM memories m WHERE guild_id=? AND parent_id IN (${parents.map(() => "?").join(",")})
      AND status='candidate' AND ${backed} ORDER BY created_at,id LIMIT ?`,
    args: [guildId, ...parents, Date.now(), memoryLimits.candidates],
  });
  const pending = z.array(row).safeParse(result.rows).data?.filter(eligible) ?? [];
  const first = pending[0];
  if (!first || (!daily && pending.length < memoryLimits.candidates)) return [];
  const related = await db.execute({
    sql: `SELECT * FROM memories m WHERE guild_id=? AND parent_id=? AND thread_id=? AND scope_type=? AND scope_id=?
      AND status='verified' AND ${backed} ORDER BY updated_at DESC,id LIMIT ?`,
    args: [
      guildId,
      first.parent_id,
      first.thread_id,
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

function compatible(records: MemoryRow[]) {
  const anchor = records[0];
  if (!anchor || anchor.status !== "candidate") return false;
  return records.every(
    (item) =>
      sameRoom(anchor, item) &&
      eligible(item) &&
      item.kind === anchor.kind &&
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
          previous.expires_at === item.expires_at &&
          previous.expires_on === item.expires_on &&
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
  if (expires <= now || note.kind === "preference") return [];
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
        note.kind,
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
  if (!first || !last || records.length !== ids.length || !compatible(records)) return [];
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
          revision=revision+1,updated_at=? WHERE id=?`,
          args: [last.id, last.revision, now, first.id],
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
      GROUP BY e.memory_id HAVING count(*)>? LIMIT 1`,
    args: [guildId, memoryLimits.sources],
  });
  return !overflow.rows.length;
}

/** One bounded model call for one audience. Failure leaves all proposed changes unapplied. */
export async function dream(
  plan: Planner,
  { daily, check = originalMessage }: { daily: boolean; check?: SourceCheck },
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
      check,
      memoryLimits.candidates + memoryLimits.existing,
    );
    if (!selected.some((item) => item.status === "candidate")) return false;
    const output = await plan({
      candidates: selected.filter((item) => item.status === "candidate").map(project),
      existing: selected.filter((item) => item.status === "verified").map(project),
    });
    const parsed = operations.safeParse(output);
    if (!parsed.success) return false;
    return atomic(db, (tx) => apply(tx, selected, parsed.data));
  });
  return Result.isOk(result) && result.value;
}
