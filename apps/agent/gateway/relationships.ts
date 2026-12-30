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
    z.strictObject({
      id: z.string(),
      channel: z.string(),
      owner: z.string(),
      at: z.int(),
      revision: z.int(),
      refs: z.array(edge).max(24),
      participants: z.array(z.string()).max(24),
      topics: z.array(z.string()).max(12),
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
  | { kind: "ignore" | "new" | "ambiguous" }
  | { kind: "match"; branch: Branch; reason: "reference" | "expected" | "continuity" | "thread" };

/** Keep only equality hints. Text must come from a fresh, authorized Discord read. */
function topics(text: string) {
  return (text.toLowerCase().match(/[\p{L}]{3,}/gu) ?? [])
    .filter(
      (word) =>
        !/^(?:the|how|what|this|that|can|you|your|for|plan|and|are|here|where|when|now|again|still|please|with|into|could|one|about|help|make|turn|just|also|idea|ideas|wack)$/u.test(
          word,
        ),
    )
    .slice(0, 12)
    .map((word) => Bun.hash(word).toString(36));
}

function choose(matches: Branch[], reason: "expected" | "continuity", direct: boolean): Resolution {
  const branch = matches[0];
  if (branch && matches.length === 1) return { kind: "match", branch, reason };
  if (!direct) return { kind: "ignore" };
  return { kind: branch ? "ambiguous" : "new" };
}

/** A bystander's activity must not make an old conversation the current one. */
function lastReply(entry: Branch, { owner, channel, at }: Input) {
  const requests = new Set(
    entry.refs
      .filter((ref) => !ref.bot && ref.channel === channel && ref.owner === owner)
      .map((ref) => ref.source),
  );
  const reply = entry.refs.findLast(
    (ref) =>
      ref.bot &&
      ref.channel === channel &&
      ref.at <= at &&
      ref.at > at - replyWindow &&
      ref.reference &&
      requests.has(ref.reference),
  );
  return reply?.at ?? 0;
}

function continueTopic(mine: Branch[], addressed: Branch[], input: Input): Resolution {
  const words = new Set(topics(input.text));
  const score = (entry: Branch) => entry.topics.filter((word) => words.has(word)).length;
  const best = Math.max(0, ...mine.map(score));
  const candidates = mine.filter((entry) => score(entry) === best);
  if (input.direct && candidates.length > 1) {
    const questions = candidates.filter((entry) => addressed.includes(entry));
    if (questions.length) return choose(questions, "expected", true);
    if (!best) {
      const times = candidates.map((entry) => lastReply(entry, input));
      const latest = Math.max(...times);
      // Unrelated old topics cannot bind a new mention to a task.
      if (!latest) return { kind: "new" };
      return choose(
        candidates.filter((_, i) => times[i] === latest),
        "continuity",
        true,
      );
    }
  }
  return choose(candidates, "continuity", input.direct);
}

/** Prefer actual reply edges to inferred context. Do not guess between two open questions. */
function resolvePath(rows: Branch[], input: Input): Resolution {
  const { channel, owner, text, direct, reference, at } = input;
  const eligible = rows.filter((entry) => entry.channel === channel || entry.thread === channel);
  if (reference) {
    const branch = eligible.find((entry) =>
      entry.refs.some((ref) => ref.source === reference && ref.channel === channel),
    );
    return branch
      ? { kind: "match", branch, reason: "reference" }
      : { kind: direct ? "new" : "ignore" };
  }
  const open = eligible.filter(
    (entry) =>
      entry.until &&
      entry.until > at &&
      entry.until <= at + replyWindow &&
      entry.expectedChannel === channel,
  );
  const addressed = open.filter((entry) => entry.expected === owner);
  if (
    /^(?:\d+|probably|about|around|i think|maybe|roughly|approximately|we have|it['’]s|there are)\b/iu.test(
      text,
    )
  ) {
    if (addressed.length) return choose(addressed, "expected", direct);
    if (
      !direct &&
      open.length &&
      /^(?:(?:probably|about|around|maybe|roughly|approximately|we have|there are) )?\d+(?:[-–.]\d+)?(?: [\p{L}]+){0,2}[.! ]*$/iu.test(
        text,
      )
    )
      return choose(open, "continuity", false);
  }
  const branch = eligible.find((entry) => entry.thread === channel);
  if (branch) return { kind: "match", branch, reason: "thread" };
  if (
    /\b(?:that|this|those|it|the plan|we (?:just )?discussed|our discussion|turn .+ into|go ahead|instead|make a plan|what about|how about|the .+ one|same)\b/iu.test(
      text,
    )
  ) {
    const mine = eligible.filter((entry) => entry.participants.includes(owner));
    return continueTopic(mine, addressed, input);
  }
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
    const { parent, text, source, channel, owner, at, reference } = input;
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
            participants: [],
            topics: topics(text),
            refs: [],
          };
      if (!next) return next;
      if (!bot && !next.participants.includes(owner))
        next.participants = [owner, ...next.participants].slice(0, 24);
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
