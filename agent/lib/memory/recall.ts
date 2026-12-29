/** @fileoverview Select relevant verified records and recheck the original Discord sources at every use. */
import { setTimeout } from "node:timers/promises";

import type { Client } from "@libsql/client";
import { Result, TaggedError } from "better-result";

import { guildId } from "../../../shared/access.ts";
import { database } from "../../../shared/database.ts";
import {
  memoryLimits,
  type MemoryHit,
  type MemoryRef,
  type SourceCheck,
} from "../../../shared/memory.ts";
import type { Subject } from "../../../shared/wire.ts";
import { checkEvidence } from "./evidence.ts";
import {
  acceptsState,
  audience,
  backed,
  inScope,
  eligible,
  type MemoryRow,
  parentProject,
  project,
  type ReviewState,
  row,
} from "./store.ts";

const stop = new Set(
  "would could please everyone what where when which how why the was were that this these those there are for from and our with your about you your remember remind does have".split(
    " ",
  ),
);

function terms(text: string) {
  if (/^(?:hey|hi|hello|meowdy|thanks|yo|good (?:morning|night))\b[\s!?.]*$/iu.test(text.trim()))
    return [];
  return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu))]
    .filter((word) => !stop.has(word))
    .slice(0, 12);
}

function allowed(subject: Subject, item: MemoryRow) {
  if (inScope(subject, item)) return true;
  if (item.parent_id !== subject.parent)
    return (
      subject.organizer &&
      audience(subject) !== "off" &&
      eligible(item) &&
      item.scope_type === "organizers" &&
      item.thread_id === item.parent_id &&
      item.scope_id === guildId &&
      (item.kind === "procedure" || item.kind === "decision") &&
      inScope({ ...subject, parent: item.parent_id, thread: item.parent_id }, item)
    );
  if (item.thread_id !== subject.parent || item.scope_type !== "organizers") return false;
  return inScope({ ...subject, thread: subject.parent }, item);
}

/** Estimate token use without loading a model tokenizer on the gateway. Count non-ASCII text conservatively. */
function cost(hits: MemoryHit[]) {
  const text = JSON.stringify(hits);
  const ascii = text.replaceAll(/\P{ASCII}/gu, "").length;
  return Math.ceil(ascii / 3) + (text.length - ascii) * 2;
}
function bounded(records: MemoryRow[]) {
  const hits: MemoryHit[] = [];
  for (const item of records) {
    const entry = project(item);
    if (hits.length === memoryLimits.items) break;
    if (hits.some((prior) => prior.content === entry.content)) continue;
    if (cost([...hits, entry]) <= memoryLimits.tokens) hits.push(entry);
  }
  return hits;
}

async function select(
  db: Client,
  subject: Subject,
  check: SourceCheck,
  words: string[],
  refs: readonly MemoryRef[],
) {
  const score = words.map(() => "(instr(lower(m.content), ?) > 0)").join(" + ") || "1";
  const ids = refs.map(() => "?").join(",");
  const boundary = audience(subject);
  const shared = boundary !== "off" && boundary.kind === "organizers" && subject.organizer;
  const query = await db.execute({
    sql: `SELECT m.*, ${score} AS relevance FROM memories m
      WHERE guild_id=? AND ((parent_id=? AND (thread_id IN (?,?) OR (scope_type='project' AND scope_id=?)))
        OR (?=1 AND thread_id=parent_id AND scope_type='organizers' AND kind IN ('procedure','decision') AND EXISTS
        (SELECT 1 FROM memory_reviews r WHERE r.memory_id=m.id AND r.revision=m.revision-1 AND r.decision IN ('approve','resolve')))) AND organizer=?
        AND (thread_id=? OR (?=1 AND m.scope_type='organizers' AND m.thread_id=m.parent_id AND m.kind='procedure' AND EXISTS (SELECT 1 FROM memory_reviews r WHERE r.memory_id=m.id AND r.revision=m.revision-1 AND r.decision IN ('approve','resolve'))) OR NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.memory_id=m.id AND e.source_type='receipt'))
        AND status='verified' AND ${backed} AND relevance>0
        ${ids ? "AND m.id IN (" + ids + ")" : ""}
      ORDER BY relevance DESC, updated_at DESC, m.id LIMIT ?`,
    args: [
      ...words,
      guildId,
      subject.parent,
      subject.parent,
      subject.thread,
      parentProject(subject.parent),
      Number(shared),
      Number(subject.organizer),
      subject.thread,
      Number(shared),
      Date.now(),
      ...refs.map((entry) => entry.id),
      memoryLimits.existing,
    ],
  });
  const rows = query.rows.flatMap((entry) => {
    const item = row.safeParse(entry).data;
    if (!item || !allowed(subject, item)) return [];
    if (
      refs.length &&
      !refs.some((entry) => entry.id === item.id && entry.revision === item.revision)
    )
      return [];
    return [item];
  });
  const candidates = rows.slice(0, memoryLimits.items);
  const valid = await checkEvidence(db, candidates, check);
  if (!valid.length) return [];
  // Re-read revisions after Discord I/O so a concurrent revocation invalidates the result.
  const fresh = await db.execute({
    sql: `SELECT id,revision FROM memories m WHERE status='verified' AND ${backed}
      AND id IN (${valid.map(() => "?").join(",")})`,
    args: [Date.now(), ...valid.map((item) => item.id)],
  });
  return bounded(
    valid.filter(
      (item) =>
        allowed(subject, item) &&
        fresh.rows.some((record) => record.id === item.id && record.revision === item.revision),
    ),
  );
}

async function lookup(
  subject: Subject,
  words: string[],
  refs: readonly MemoryRef[],
  check: SourceCheck,
  db?: Client,
): Promise<MemoryHit[]> {
  if (
    audience(subject) === "off" ||
    refs.length > memoryLimits.items ||
    !(words.length || refs.length)
  )
    return [];
  const client = db ?? database();
  if (!client) return [];
  const result = await Result.tryPromise(() =>
    Promise.race([
      select(client, subject, check, words, refs),
      setTimeout(refs.length ? 5000 : 1200, [], { ref: false }),
    ]),
  );
  return Result.isOk(result) ? result.value : [];
}

/** Casual exchanges need no durable reads. Expired and unverified records never enter the result. */
export async function recall(
  subject: Subject,
  text: string,
  check: SourceCheck,
  db?: Client,
): Promise<MemoryHit[]> {
  return lookup(subject, terms(text), [], check, db);
}

/** During reconstruction select the surviving evidence. Delivery still requires the entire set. */
export function availableMemories(
  subject: Subject,
  refs: readonly MemoryRef[],
  check: SourceCheck,
  db?: Client,
) {
  return lookup(subject, [], refs, check, db);
}

/** Never let an edited or missing source silently change the meaning of an already prepared answer. */
export async function readMemories(
  subject: Subject,
  refs: readonly MemoryRef[],
  check: SourceCheck,
  db?: Client,
) {
  const hits = await availableMemories(subject, refs, check, db);
  return hits.length === refs.length ? hits : [];
}

/** Reauthorize the exact revision set at the boundary where the answer leaves the application. */
export async function stillVisible(
  subject: Subject,
  refs: readonly MemoryRef[],
  check: SourceCheck,
  db?: Client,
) {
  return !refs.length || (await readMemories(subject, refs, check, db)).length === refs.length;
}

class ReviewUnavailable extends TaggedError("ReviewUnavailable") {}

/** Recheck every source before disclosing even an opaque review reference. */
export async function validReviewRefs(
  subject: Subject,
  refs: readonly MemoryRef[],
  check: SourceCheck,
  db = database(),
  state: ReviewState = "review",
): Promise<Result<MemoryRef[], ReviewUnavailable>> {
  if (!db || audience(subject) === "off" || refs.length > memoryLimits.items)
    return Result.err(new ReviewUnavailable());
  if (!refs.length) return Result.ok([]);
  const result = await Result.tryPromise(async () => {
    const read = async () => {
      const query = await db.execute({
        sql: `SELECT * FROM memories m WHERE guild_id=? AND id IN (${refs.map(() => "?").join(",")}) AND ${backed}`,
        args: [guildId, ...refs.map((ref) => ref.id), Date.now()],
      });
      return query.rows.flatMap((entry) => {
        const item = row.safeParse(entry).data;
        if (!item || !acceptsState(item.status, state) || !inScope(subject, item)) return [];
        return refs.some((ref) => ref.id === item.id && ref.revision === item.revision)
          ? [item]
          : [];
      });
    };
    const checked = await checkEvidence(db, await read(), check);
    if (!checked.length) return [];
    const fresh = await read();
    return checked
      .filter(({ id, revision }) =>
        fresh.some((item) => item.id === id && item.revision === revision),
      )
      .map(({ id, revision }) => ({ id, revision }));
  });
  return result.mapError(() => new ReviewUnavailable());
}

/** Review cards obey the same evidence checks, but review records never enter ordinary recall. */
export async function validProposalSources(
  subject: Subject,
  ref: MemoryRef,
  check: SourceCheck,
  db = database(),
  state: ReviewState = "review",
) {
  const result = await validReviewRefs(subject, [ref], check, db, state);
  return Result.isOk(result) && result.value.length === 1;
}
