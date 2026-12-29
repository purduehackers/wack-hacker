/** @fileoverview A derived record requires every source, even when several records cite the same message. */
import type { Client } from "@libsql/client";
import { z } from "zod";

import { memoryLimits, type SourceCheck } from "../../../shared/memory.ts";
import { discordId } from "../../../shared/policy.ts";
import type { MemoryRow } from "./store.ts";

const evidence = z.object({
  memory_id: z.uuid(),
  channel_id: discordId,
  author_id: discordId,
  source_id: discordId,
  source_type: z.literal("discord"),
  revoked_at: z.null(),
});

function key(source: z.output<typeof evidence>) {
  return [source.channel_id, source.source_id, source.author_id].join("/");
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
  const parsed = z.array(evidence).safeParse(sources.rows);
  if (!parsed.success) return [];
  const selected = candidates.map((item) =>
    parsed.data.filter((entry) => entry.memory_id === item.id),
  );
  const unique = [...new Map(selected.flat().map((entry) => [key(entry), entry])).values()].slice(
    0,
    budget,
  );
  const valid = new Set<string>();
  for (let i = 0; i < unique.length; i += 4) {
    await Promise.all(
      unique.slice(i, i + 4).map(async (entry) => {
        if (
          await check({
            channel: entry.channel_id,
            source: entry.source_id,
            owner: entry.author_id,
          })
        )
          valid.add(key(entry));
      }),
    );
  }
  return candidates.filter((_, index) => {
    const refs = selected[index];
    return (
      refs?.length &&
      refs.length <= memoryLimits.sources &&
      refs.every((entry) => valid.has(key(entry)))
    );
  });
}
