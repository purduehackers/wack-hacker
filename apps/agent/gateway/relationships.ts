/** @fileoverview Keep short-lived Discord reply paths independent of Eve sessions and authority. */

import { Result } from "better-result";
import { z } from "zod";

import type { Ledger } from "./ledger.ts";

const idle = 1800;
const replyWindow = 75_000;
const edge = z.strictObject({
  source: z.string(),
  owner: z.string(),
  channel: z.string(),
  at: z.int(),
  reference: z.string().optional(),
  bot: z.boolean(),
  suggestion: z.boolean().optional(),
});
const graph = z
  .array(
    // Discard topic hashes and participant lists from older Redis records.
    z.object({
      id: z.string(),
      channel: z.string(),
      owner: z.string(),
      at: z.int(),
      revision: z.int(),
      refs: z.array(edge).max(24),
      expected: z.string().optional(),
      expectedChannel: z.string().optional(),
      until: z.int().optional(),
      reservation: z.string().optional(),
      leader: z.string().optional(),
      thread: z.string().optional(),
    }),
  )
  .max(48);
export type Branch = z.output<typeof graph>[number];
export type Input = Omit<z.output<typeof edge>, "bot"> & {
  parent: string;
  text: string;
  direct: boolean;
};
export type Resolution =
  | { kind: "ignore" | "new" }
  | { kind: "match"; branch: Branch; reason: "reference" | "expected" | "thread" };

/** Prefer actual reply edges to inferred context. Do not guess between two open questions. */
function resolvePath(rows: Branch[], input: Input): Resolution {
  const { channel, owner, direct, reference, at } = input;
  const eligible = rows.filter((entry) => entry.channel === channel || entry.thread === channel);
  if (reference) {
    const branch = eligible.find((entry) =>
      entry.refs.some((ref) => ref.source === reference && ref.channel === channel),
    );
    return branch
      ? { kind: "match", branch, reason: "reference" }
      : { kind: direct ? "new" : "ignore" };
  }
  const addressed = eligible.filter(
    (entry) =>
      entry.expected === owner &&
      entry.expectedChannel === channel &&
      entry.until &&
      entry.until > at &&
      entry.until <= at + replyWindow,
  );
  const [expected] = addressed;
  if (!direct && expected && addressed.length === 1)
    return { kind: "match", branch: expected, reason: "expected" };
  const branch = eligible.find((entry) => entry.thread === channel);
  if (branch) return { kind: "match", branch, reason: "thread" };
  // The router sees surrounding chat without binding a new mention to a task by word overlap.
  return { kind: direct ? "new" : "ignore" };
}

/** A fenced compare-and-set serializes promotions and preserves concurrent contributions. */
export class Relationships {
  readonly #ledger: Pick<Ledger, "read" | "cas">;
  constructor(ledger: Pick<Ledger, "read" | "cas">) {
    this.#ledger = ledger;
  }

  async #load(parent: string) {
    const key = "paths:" + parent;
    const raw = await this.#ledger.read(key);
    const parsed = Result.try((): unknown => JSON.parse(raw ?? "[]"));
    const rows = graph.safeParse(Result.isOk(parsed) ? parsed.value : raw).data;
    return { key, raw, rows: rows?.filter((entry) => entry.at > Date.now() - idle * 1000) };
  }

  async #update(
    parent: string,
    id: string,
    change: (entry: Branch | undefined) => Branch | undefined,
  ): Promise<Branch | undefined> {
    let saved: Branch | undefined;
    for (let i = 0; i < 12 && !saved; i++) {
      const { key, raw, rows } = await this.#load(parent);
      if (!rows) break;
      const previous = rows.find((entry) => entry.id === id);
      const next = change(previous);
      if (!next || next === previous) return next;
      next.revision = (previous?.revision ?? 0) + 1;
      const batch = [next, ...rows.filter((entry) => entry.id !== id)];
      if (batch.length > 48) {
        const oldest = batch.findLastIndex((entry) => !entry.reservation);
        if (oldest <= 0) break;
        batch.splice(oldest, 1);
      }
      if (await this.#ledger.cas(key, raw, JSON.stringify(batch), idle)) saved = next;
    }
    return saved;
  }

  async get(parent: string, id: string) {
    return (await this.#load(parent)).rows?.find((entry) => entry.id === id);
  }

  async resolve(input: Input): Promise<Resolution> {
    const { rows } = await this.#load(input.parent);
    return rows ? resolvePath(rows, input) : { kind: "ignore" };
  }

  record(
    input: Input,
    id: string,
    options: { question?: boolean; bot?: boolean; suggestion?: boolean } = {},
  ) {
    const { parent, source, channel, owner, at, reference } = input;
    const bot = options.bot ?? false;
    return this.#update(parent, id, (entry): Branch | undefined => {
      if (!entry && (bot || id !== source)) return entry;
      if (entry?.refs.some((item) => item.source === source)) return entry;
      const next: Branch | undefined = entry
        ? entry.channel === channel || entry.thread === channel
          ? { ...entry }
          : undefined
        : {
            id,
            channel,
            owner,
            at,
            revision: 0,
            refs: [],
          };
      if (!next) return next;
      if (options.question && bot) {
        next.expected =
          next.refs.find((item) => item.source === reference && !item.bot)?.owner ?? next.owner;
        next.expectedChannel = channel;
        next.until = at + replyWindow;
      } else if (next.expected === owner) {
        delete next.expected;
        delete next.expectedChannel;
        delete next.until;
      }
      next.at = Math.max(next.at, at);
      next.refs = [
        ...next.refs,
        { source, channel, owner, at, reference, bot, suggestion: options.suggestion },
      ].slice(-24);
      return next;
    });
  }

  /** Retries recover the same winner even after losing a thread creation acknowledgement. */
  async reserve(parent: string, id: string, source: string) {
    const entry = await this.#update(parent, id, (branch) => {
      if (!branch || branch.reservation || branch.channel !== parent) return branch;
      const leader = branch.refs.find(
        (item) => item.source === source && !item.bot && item.channel === parent,
      )?.owner;
      return leader ? { ...branch, reservation: source, leader } : branch;
    });
    return entry?.reservation;
  }

  async promote(parent: string, id: string, source: string, thread: string) {
    const entry = await this.#update(parent, id, (branch) =>
      branch?.reservation === source && !branch.thread ? { ...branch, thread } : branch,
    );
    return entry?.reservation === source && entry.thread === thread;
  }

  async release(parent: string, id: string, source: string) {
    await this.#update(parent, id, (branch) =>
      branch?.reservation === source && !branch.thread
        ? { ...branch, reservation: undefined, leader: undefined }
        : branch,
    );
  }
}
