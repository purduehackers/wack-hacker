/** @fileoverview Evidence, review and supersession share one revision fence. Storage failure never grants access. */
import type { Client, Transaction } from "@libsql/client";
import { Result } from "better-result";
import { z } from "zod";

import { discordAuth, guildId, hasCapability, recheckCapability } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import {
  memoryHit,
  memoryLimits,
  type MemoryHit,
  type MemoryRef,
  type MemoryScope,
} from "../../../shared/memory.ts";
import { channelIds, channelPolicy, discordId } from "../../../shared/policy.ts";
import type { Subject } from "../../../shared/wire.ts";

export const row = z.object({
  ...memoryHit.shape,
  guild_id: z.literal(guildId),
  created_at: z.int(),
  parent_id: discordId,
  thread_id: discordId,
  owner_id: discordId,
  organizer: z.literal([0, 1]),
  scope_type: z.enum(["public", "organizers", "project", "member"]),
  scope_id: z.union([discordId, z.string().regex(/^parent:[1-9]\d{16,19}$/u)]),
  status: z.enum(["candidate", "review", "verified", "disputed"]),
  expires_at: z.int().nullable(),
  expires_on: z.int().nullable(),
  replaces: z.uuid().nullable(),
  replaces_revision: z.int().nonnegative().nullable(),
});
export type MemoryRow = z.output<typeof row>;

/** A derived record loses visibility if even one of its original evidence sources becomes inaccessible. */
export const organizationNote =
  "(m.organizer=1 AND m.scope_type='organizers' AND m.thread_id=m.parent_id AND m.kind IN ('procedure','decision','observation'))";
export const backed = `(expires_at IS NULL OR expires_at > ?)
  AND (m.admission_key NOT LIKE 'receipt:%' OR EXISTS
    (SELECT 1 FROM memory_evidence e WHERE e.memory_id=m.id AND e.source_type='receipt'))
  AND EXISTS (SELECT 1 FROM memory_evidence e WHERE e.memory_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.memory_id = m.id
    AND (e.revoked_at IS NOT NULL OR (e.channel_id NOT IN (m.parent_id, m.thread_id)
      AND NOT (m.scope_type='project' AND m.scope_id='parent:' || m.parent_id) AND NOT ${organizationNote})
      OR (e.source_type='receipt' AND NOT ${organizationNote} AND (e.channel_id<>m.thread_id OR e.author_id<>m.owner_id))
      OR e.source_scope <> m.scope_type OR e.scope_id <> m.scope_id))`;

/** Use a distinct scope key so a policy change cannot widen old thread records. */
export function parentProject(parent: string) {
  const policy = channelPolicy(parent);
  if (policy.projectScope !== "parent" || policy.memory === "ephemeral") return "";
  if (policy.environment === "organizer" || policy.environment === "project")
    return "parent:" + parent;
  return "";
}

/** An explicit project grant must still match this parent at recall and delivery. */
export function sharedProject(item: MemoryRow) {
  return item.scope_type === "project" && item.scope_id === parentProject(item.parent_id);
}

/** Only organization-level decisions, procedures and observations may connect different rooms. */
export function organizational(item: MemoryRow) {
  return (
    item.organizer === 1 &&
    item.scope_type === "organizers" &&
    item.scope_id === guildId &&
    item.thread_id === item.parent_id &&
    ["procedure", "decision", "observation"].includes(item.kind)
  );
}

/** A schedule has no speaker. Keep the original scope of each source. */
export function eligible(item: MemoryRow) {
  const policy = channelPolicy(item.parent_id);
  const restricted = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "").data;
  if (
    !restricted ||
    policy.memory === "ephemeral" ||
    !policy.capabilities.includes("memory.propose") ||
    restricted.includes(item.parent_id) !== Boolean(item.organizer)
  )
    return false;
  if (item.scope_type === "member") return item.scope_id === item.owner_id && !!item.organizer;
  if (sharedProject(item)) return true;
  if (policy.memory === "project")
    return item.scope_type === "project" && item.scope_id === item.thread_id;
  return (
    item.scope_type === (item.organizer ? "organizers" : "public") && item.scope_id === guildId
  );
}

/** The destination determines the maximum audience even when an organizer is the speaker. */
export function audience(subject: Subject): MemoryScope | "off" {
  const policy = channelPolicy(subject.parent);
  if (policy.memory === "ephemeral" || !hasCapability(discordAuth(subject), "memory.propose"))
    return "off";
  const restricted = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "").data;
  if (!restricted || (restricted.includes(subject.parent) && !subject.organizer)) return "off";
  // Parent-level organizer knowledge and shared project threads can coexist.
  if (
    subject.thread === subject.parent &&
    policy.memory === "review" &&
    restricted.includes(subject.parent)
  )
    return { kind: "organizers" };
  const shared = parentProject(subject.parent);
  if (shared) return { kind: "project", projectId: shared };
  if (policy.memory === "project") return { kind: "project", projectId: subject.thread };
  if (restricted.includes(subject.parent)) return { kind: "organizers" };
  return { kind: "public" };
}

/** Project sharing changes the scope of thread notes, not the audience of a parent decision. */
export function organizerKnowledge(subject: Subject) {
  const scope = audience({ ...subject, thread: subject.parent });
  return scope !== "off" && scope.kind === "organizers";
}

/** Member preferences stay with their author in the original conversation. */
export function inScope(subject: Subject, item: MemoryRow) {
  const scope = audience(subject);
  if (
    scope === "off" ||
    item.organizer !== Number(subject.organizer) ||
    item.parent_id !== subject.parent
  )
    return false;
  if (sharedProject(item)) return true;
  if (organizational(item) && organizerKnowledge(subject)) return true;
  if (item.thread_id !== subject.thread) return false;
  if (item.scope_type === "member")
    return item.owner_id === subject.owner && item.scope_id === subject.owner;
  // Existing thread decisions retain their narrower scope after a project opts in.
  if (scope.kind === "project" && scope.projectId === parentProject(subject.parent)) {
    if (channelPolicy(subject.parent).memory === "project")
      return item.scope_type === "project" && item.scope_id === subject.thread;
    return item.scope_type === "organizers" && subject.organizer && item.scope_id === guildId;
  }
  return (
    item.scope_type === scope.kind &&
    item.scope_id === (scope.kind === "project" ? scope.projectId : guildId)
  );
}

/** Keep storage fields out of the model's context and bind replacement proposals to the old revision. */
export function project(item: MemoryRow): MemoryHit {
  const hit = { id: item.id, revision: item.revision, content: item.content, kind: item.kind };
  if (item.replaces && Number.isInteger(item.replaces_revision))
    return { ...hit, replaces: { id: item.replaces, revision: item.replaces_revision ?? -1 } };
  return hit;
}

function card(item: MemoryRow) {
  const hit = project(item);
  if (sharedProject(item)) hit.shared = true;
  if (organizational(item)) hit.organization = true;
  return hit;
}

/** Roll back all related changes if the reviewed revision changed or storage failed. */
export async function atomic(db: Client, change: (tx: Transaction) => Promise<boolean>) {
  const opened = await Result.tryPromise(() => db.transaction("write"));
  if (Result.isError(opened)) return false;
  const tx = opened.value;
  const result = await Result.tryPromise(async () => {
    const accepted = await change(tx);
    if (accepted) await tx.commit();
    else await tx.rollback();
    return accepted;
  });
  tx.close();
  return Result.isOk(result) && result.value;
}

async function reviewer(subject: Subject) {
  if (audience(subject) === "off") return false;
  const auth = discordAuth(subject);
  if (subject.organizer) return hasCapability(auth, "memory.review");
  return recheckCapability(auth, "memory.review");
}

/** Project cards are public. A member preference can never appear on one, even for its author. */
function reviewable(subject: Subject, item: MemoryRow) {
  return inScope(subject, item) && (subject.organizer || item.scope_type === "project");
}

/** Distinguish storage failure from a successful query with no pending reviews. */
export async function readReviewQueue(
  subject: Subject,
  db = database(),
  state: "pending" | "verified" | "disputed" = "pending",
) {
  let pending: MemoryHit[] | undefined;
  if (db && (await reviewer(subject))) {
    const query = await Result.tryPromise(() =>
      db.execute({
        sql: `SELECT * FROM memories m WHERE guild_id = ? AND parent_id = ?
          AND (thread_id = ? OR (scope_type='project' AND scope_id=?) OR ${organizationNote})
          AND status IN (?,?) AND organizer=? AND (scope_type <> 'member' OR scope_id = ?) AND ${backed}
          ORDER BY created_at DESC, id LIMIT ?`,
        args: [
          guildId,
          subject.parent,
          subject.thread,
          parentProject(subject.parent),
          state === "pending" ? "candidate" : state,
          state === "pending" ? "review" : state,
          Number(subject.organizer),
          subject.organizer ? subject.owner : "",
          Date.now(),
          memoryLimits.items,
        ],
      }),
    );
    if (Result.isOk(query))
      pending = query.value.rows.flatMap((entry) => {
        const item = row.safeParse(entry).data;
        return item && reviewable(subject, item) ? [project(item)] : [];
      });
  }
  return pending;
}

/** A caller that only needs suggestions can skip the queue when storage is unavailable. */
export async function reviewQueue(subject: Subject, db = database()): Promise<MemoryHit[]> {
  return (await readReviewQueue(subject, db)) ?? [];
}

async function current(tx: Transaction | Client, subject: Subject, ref: MemoryRef) {
  const query = await tx.execute({
    sql: `SELECT * FROM memories m WHERE guild_id = ? AND id = ? AND revision = ? AND ${backed}`,
    args: [guildId, ref.id, ref.revision, Date.now()],
  });
  return row.refine((item) => reviewable(subject, item)).safeParse(query.rows[0]).data;
}

/** Opening the same card after a crash must not change its payload or invalidate the original binding. */
async function openProposal(
  subject: Subject,
  ref: MemoryRef,
  db = database(),
): Promise<MemoryHit[]> {
  if (!db || !(await reviewer(subject))) return [];
  let proposal: MemoryHit | undefined;
  const ok = await atomic(db, async (tx) => {
    const item = await current(tx, subject, ref);
    if (!item || (item.status !== "candidate" && item.status !== "review")) return false;
    if (item.status === "candidate")
      await tx.execute({
        sql: "UPDATE memories SET status = 'review', updated_at = ? WHERE id = ?",
        args: [Date.now(), ref.id],
      });
    proposal = card(item);
    return true;
  });
  return ok && proposal ? [proposal] : [];
}

export type ReviewState = "review" | "verified" | "disputed" | "active" | "pending";

/** Revocation can retire a verified or disputed revision. */
export function acceptsState(status: MemoryRow["status"], state: ReviewState) {
  if (state === "pending") return status === "candidate" || status === "review";
  return state === "active" ? status === "verified" || status === "disputed" : status === state;
}

/** The approval worker binds the same revision it displayed to the reviewer. */
export async function reviewProposal(
  subject: Subject,
  ref: MemoryRef,
  db = database(),
  state: ReviewState = "review",
) {
  if (state === "review") return (await openProposal(subject, ref, db)).at(0);
  const hits: MemoryHit[] = [];
  if (db && (await reviewer(subject))) {
    const found = await Result.tryPromise(() => current(db, subject, ref));
    if (Result.isOk(found) && found.value && acceptsState(found.value.status, state))
      hits.push(card(found.value));
  }
  return hits.at(0);
}

type Decision = "approve" | "reject" | "dispute" | "resolve" | "revoke";

function transition(item: MemoryRow, decision: Decision) {
  if (item.status === "review" && decision === "approve") return "verified";
  if (item.status === "review" && decision === "reject") return "rejected";
  if (item.status === "verified" && decision === "dispute") return "disputed";
  if (item.status === "disputed" && decision === "resolve") return "verified";
  if ((item.status === "verified" || item.status === "disputed") && decision === "revoke")
    return "revoked";
  return false;
}

async function replace(tx: Transaction, subject: Subject, replacement: MemoryRow, now: number) {
  if (!replacement.replaces) return true;
  const prior = await current(tx, subject, {
    id: replacement.replaces,
    revision: replacement.replaces_revision ?? -1,
  });
  if (
    !prior ||
    (prior.status !== "verified" && prior.status !== "disputed") ||
    prior.kind !== replacement.kind ||
    prior.scope_type !== replacement.scope_type ||
    prior.scope_id !== replacement.scope_id ||
    prior.id === replacement.id
  )
    return false;
  await tx.execute({
    sql: "UPDATE memories SET status='superseded', superseded_by=?, revision=revision+1, updated_at=? WHERE id=?",
    args: [replacement.id, now, prior.id],
  });
  await record(tx, prior, subject.owner, "supersede", { now });
  return true;
}

async function record(
  tx: Transaction,
  item: MemoryRow,
  reviewerId: string,
  decision: Decision | "supersede",
  { now, actionId }: { now: number; actionId?: string | undefined },
) {
  await tx.execute({
    sql: `INSERT INTO memory_reviews(memory_id,revision,reviewer_id,decision,reviewed_at,action_id)
         VALUES (?,?,?,?,?,NULLIF(?,''))`,
    args: [item.id, item.revision, reviewerId, decision, now, actionId ?? ""],
  });
}

/** Only the authenticated approval handler can settle a proposal. A model cannot supply the reviewer. */
export async function review(
  subject: Subject,
  ref: MemoryRef,
  decision: Decision,
  db = database(),
  action?: string | { id: string; reserve(tx: Transaction): Promise<boolean> },
) {
  if (!db || !(await reviewer(subject))) return false;
  return atomic(db, async (tx) => {
    const item = await current(tx, subject, ref);
    if (!item) return false;
    const status = transition(item, decision);
    if (!status) return false;
    if (action instanceof Object && !(await action.reserve(tx))) return false;
    const actionId = action instanceof Object ? action.id : action;
    const now = Date.now();
    if (decision === "approve" && !(await replace(tx, subject, item, now))) return false;
    await record(tx, item, subject.owner, decision, { now, actionId });
    const result = await tx.execute({
      sql: `UPDATE memories SET status=?, revision=revision+1, updated_at=?,
        content=CASE WHEN ? IN ('rejected','revoked') THEN '[removed]' ELSE content END,
        expires_at=CASE WHEN ?='verified' AND kind NOT IN ('commitment','observation') THEN expires_on ELSE expires_at END
        WHERE id=? AND revision=? AND (expires_at IS NULL OR expires_at>?)`,
      args: [status, now, status, status, item.id, item.revision, now],
    });
    return result.rowsAffected === 1;
  });
}

/** Explicit Discord deletion revokes every derived record, including evidence copied into a merge. */
export async function revokeSource(source: string, db = database()) {
  if (!db) return 0;
  const now = Date.now();
  const result = await Result.tryPromise(() =>
    db.batch(
      [
        {
          sql: `UPDATE memory_evidence SET revoked_at=? WHERE source_type='discord'
      AND source_id=? AND revoked_at IS NULL`,
          args: [now, source],
        },
        {
          sql: `UPDATE memories SET content='[removed]', status=CASE status WHEN 'candidate' THEN 'discarded' WHEN 'review' THEN 'rejected' WHEN 'superseded' THEN 'superseded' ELSE 'revoked' END,
      revision=revision+1, updated_at=? WHERE guild_id=? AND status IN ('candidate','review','verified','disputed','superseded') AND content<>'[removed]'
      AND id IN (SELECT memory_id FROM memory_evidence WHERE source_type='discord' AND source_id=?)`,
          args: [now, guildId, source],
        },
      ],
      "write",
    ),
  );
  return Result.isOk(result) ? (result.value[1]?.rowsAffected ?? 0) : 0;
}

/** Retrieval checks expiry independently so a delayed sweep can never extend access. */
export async function expire(db = database(), now = Date.now()) {
  if (!db) return 0;
  const query = await Result.tryPromise(() =>
    db.execute({
      sql: `UPDATE memories SET content='[removed]', status=CASE status WHEN 'candidate' THEN 'discarded' WHEN 'superseded' THEN 'superseded' ELSE 'expired' END,
      revision=revision+1, updated_at=? WHERE guild_id=? AND expires_at<=?
      AND status IN ('candidate','review','verified','disputed','superseded') AND content<>'[removed]'`,
      args: [now, guildId, now],
    }),
  );
  return Result.isOk(query) ? query.value.rowsAffected : 0;
}
