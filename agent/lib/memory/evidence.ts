/** @fileoverview A derived record requires every source, even when several records cite the same message. */
import { createHash } from "node:crypto";

import type { Client } from "@libsql/client";
import { Result } from "better-result";
import { z } from "zod";

import { memoryLimits, type SourceCheck } from "../../../shared/memory.ts";
import { channelPolicy, discordId } from "../../../shared/policy.ts";
import { ActionStore, type ActionRecord } from "../actions.ts";
import { mayDecide } from "../approvals.ts";
import { organizational, type MemoryRow } from "./store.ts";

const source = z.object({
  memory_id: z.uuid(),
  channel_id: discordId,
  author_id: discordId,
  revoked_at: z.null(),
});
const evidence = z.discriminatedUnion("source_type", [
  source.extend({ source_id: discordId, source_type: z.literal("discord") }),
  source.extend({
    source_id: z.string().regex(/^[a-f0-9]{64}:[a-f0-9]{64}$/u),
    source_type: z.literal("receipt"),
  }),
]);
type Evidence = z.output<typeof evidence>;

/** Keep provider values out of memory and pin the exact receipt that supported the original fact. */
export function receiptId(record: ActionRecord) {
  const proof = [record.fingerprint, record.approverId, record.providerReceipt, record.updatedAt];
  return record.id + ":" + createHash("sha256").update(JSON.stringify(proof)).digest("hex");
}

/** The Discord source authorizes visibility. A separate SQL check establishes that the operation succeeded. */
async function confirmed(db: Client, entry: Evidence, item: MemoryRow) {
  if (
    !item.organizer ||
    (!organizational(item) &&
      (item.owner_id !== entry.author_id || item.thread_id !== entry.channel_id)) ||
    !(
      item.scope_type === "organizers" ||
      (item.scope_type === "project" && item.scope_id === item.thread_id)
    )
  )
    return false;
  const result = await new ActionStore(db).read(entry.source_id.slice(0, 64));
  if (Result.isError(result)) return false;
  const record = result.value;
  return (
    record.status === "confirmed" &&
    !!record.providerReceipt &&
    !!record.approverId &&
    mayDecide(record, record.approverId) &&
    ((record.provider === "discord" && record.tool === "organizer_action") ||
      (record.provider === "integration" &&
        record.tool === "integrations" &&
        item.kind === "procedure" &&
        /^[a-z-]+:(?:(?:created|accepted|delivered|applied):)?[a-f0-9]{64}$/u.test(
          record.providerReceipt,
        ))) &&
    record.principalId === entry.author_id &&
    record.destination === (organizational(item) ? entry.channel_id : item.parent_id) &&
    receiptId(record) === entry.source_id
  );
}

/** Bound Discord concurrency independently of how many documents cite the same source. */
export async function checkEvidence(
  db: Client,
  candidates: MemoryRow[],
  check: SourceCheck,
  budget = memoryLimits.sources,
) {
  if (!candidates.length) return [];
  const sources = await db.execute({
    sql: `SELECT memory_id,source_id,source_type,channel_id,author_id,revoked_at FROM memory_evidence
      WHERE memory_id IN (${candidates.map(() => "?").join(",")})`,
    args: candidates.map((item) => item.id),
  });
  const byId = new Map(candidates.map((item) => [item.id, item]));
  function sourceParent(entry: Evidence) {
    const item = byId.get(entry.memory_id);
    return item && organizational(item) ? entry.channel_id : item?.parent_id;
  }
  function key(entry: Evidence) {
    const parent = sourceParent(entry);
    return [parent, entry.channel_id, entry.source_id, entry.author_id].join("/");
  }
  const selected = candidates.map((item) => {
    const parsed = z
      .array(evidence)
      .max(memoryLimits.sources)
      .safeParse(sources.rows.filter((entry) => entry.memory_id === item.id));
    const refs = parsed.data ?? [];
    if (
      organizational(item) &&
      refs.some((entry) => {
        const policy = channelPolicy(entry.channel_id);
        return (
          policy.environment !== "organizer" ||
          policy.memory !== "review" ||
          !policy.capabilities.includes("memory.propose") ||
          (entry.source_type === "receipt" &&
            !refs.some(
              (r) =>
                r.source_type === "discord" &&
                r.author_id === entry.author_id &&
                r.channel_id === entry.channel_id,
            ))
        );
      })
    )
      return [];
    return refs;
  });
  const unique = [
    ...new Map(
      selected
        .flat()
        .filter((ref) => ref.source_type === "discord")
        .map((entry) => [key(entry), entry]),
    ).values(),
  ].slice(0, budget);
  const valid = new Set<string>();
  for (let i = 0; i < unique.length; i += 4) {
    await Promise.all(
      unique.slice(i, i + 4).map(async (entry) => {
        if (
          await check({
            parent: sourceParent(entry),
            channel: entry.channel_id,
            source: entry.source_id,
            owner: entry.author_id,
          })
        )
          valid.add(key(entry));
      }),
    );
  }
  // Check provider receipts after Discord I/O so a lost receipt blocks this very read.
  const receipts = selected
    .flat()
    .filter((entry) => entry.source_type === "receipt")
    .slice(0, budget);
  const proofs = new Set<Evidence>();
  for (let i = 0; i < receipts.length; i += 4) {
    await Promise.all(
      receipts.slice(i, i + 4).map(async (entry) => {
        const item = byId.get(entry.memory_id);
        if (item && (await confirmed(db, entry, item))) proofs.add(entry);
      }),
    );
  }
  return candidates.filter((_, index) => {
    const refs = selected[index] ?? [];
    return (
      refs.some((entry) => entry.source_type === "discord") &&
      refs.every((entry) =>
        entry.source_type === "discord" ? valid.has(key(entry)) : proofs.has(entry),
      )
    );
  });
}
