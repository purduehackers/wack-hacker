/** @fileoverview Only an explicit deadline in a reviewed source can trigger a reminder. */
import type { Client, InStatement } from "@libsql/client";
import { Result } from "better-result";
import { z } from "zod";

import { guildId } from "../../../shared/access.ts";
import { memoryLimits, type MemoryKind, type SourceCheck } from "../../../shared/memory.ts";
import { scheduledSourceCheck } from "./discord.ts";
import { checkEvidence } from "./evidence.ts";
import { backed, eligible, row } from "./store.ts";

const windowMs = 30 * 60_000;
const dateTime = z.iso.datetime({ offset: true, local: false });
const due =
  /\b(?:by|before|at|due(?: on)?)\s+(?:<t:(\d{10})(?::[tTdDfFR])?>|(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d\d:\d\d)))(?=$|[\s,.!?])/giu;
const timed = row.extend({ due_at: z.int().positive() });

/** Keep the deadline and original observation in the same capture transaction. */
export function deadlineEntry(
  id: string,
  kind: MemoryKind,
  content: string,
  expires: number,
): InStatement[] {
  if (kind !== "commitment") return [];
  const stamps = [...content.matchAll(due)];
  const first = stamps[0];
  if (!first || stamps.length !== 1) return [];
  const iso = dateTime.safeParse(first[2]).data;
  const at = iso ? Date.parse(iso) : Number(first[1]) * 1000;
  if (!Number.isSafeInteger(at) || at <= Date.now() || at >= expires) return [];
  return [
    {
      sql: "INSERT INTO memory_deadlines(memory_id, due_at) SELECT id, ? FROM memories WHERE id=? AND kind='commitment'",
      args: [at, id],
    },
  ];
}

/** Strip formatting, links, control characters and mention syntax from the public reminder. */
function reminder(note: z.output<typeof timed>) {
  const text = note.content
    .replace(due, "")
    .replace(/(?:https?:\/\/|www\.)\S+/giu, "")
    .replace(/[^\p{L}\p{N} ',!?-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (text.length < 8) return [];
  return [
    {
      destinationId: note.parent_id,
      threadId: note.thread_id,
      scheduledAt: note.due_at,
      speakerId: note.owner_id,
      key: [note.id, note.revision].join(":"),
      text: "A commitment from this conversation is due now. “" + text + "”",
    },
  ];
}

async function live(db: Client, now: number, key?: string) {
  const found = await db.execute({
    sql: `SELECT m.*,d.due_at FROM memories m JOIN memory_deadlines d ON d.memory_id=m.id
      WHERE m.guild_id=? AND m.kind='commitment' AND m.status='verified'
      AND m.admission_key LIKE 'discord:%'
      AND m.scope_type IN ('organizers','project') AND d.due_at<=? AND d.due_at>?
      AND (?='' OR m.id||':'||m.revision=?)
      AND NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.memory_id=m.id AND e.author_id<>m.owner_id)
      AND ${backed} ORDER BY d.due_at,m.id LIMIT ?`,
    args: [guildId, now, now - windowMs, key ?? "", key ?? "", now, memoryLimits.candidates],
  });
  return z.array(timed).safeParse(found.rows).data?.filter(eligible) ?? [];
}

async function reminders(db: Client, now: number, check: SourceCheck, key?: string) {
  const selected = await Result.tryPromise(async () => {
    const pending = await live(db, now, key);
    const verified = await checkEvidence(db, pending, check, memoryLimits.candidates);
    if (!verified.length) return [];
    // A revocation or supersession during Discord I/O must win.
    const fresh = await live(db, now, key);
    return fresh.flatMap((item) => {
      const active = verified.some(
        (prior) =>
          prior.id === item.id &&
          prior.revision === item.revision &&
          prior.content === item.content,
      );
      return active ? reminder(item) : [];
    });
  });
  return Result.isOk(selected) ? selected.value : [];
}

/** Queue only the deadline and opaque reference. Recheck evidence before dispatch. */
export async function dueCommitments(
  db: Client,
  now: number,
  check: SourceCheck = scheduledSourceCheck(),
) {
  const dueNow = await reminders(db, now, check);
  return dueNow.map(({ destinationId, key, scheduledAt, speakerId }) => ({
    destinationId,
    key,
    scheduledAt,
    speakerId,
  }));
}

/** The original conversation is the only eligible destination, even in a shared project. */
export async function commitmentContent(
  db: Client,
  key: string,
  now: number,
  check: SourceCheck = scheduledSourceCheck(),
) {
  const jobs = /^[0-9a-f-]{36}:\d{1,16}$/u.test(key) ? await reminders(db, now, check, key) : [];
  return jobs.at(0);
}
