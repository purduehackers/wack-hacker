/** @fileoverview Compare generated review paths with persisted revisions and visibility after every step. */
import { expect, test } from "bun:test";

import { panic } from "better-result";
import { getPathsFromEvents, getSimplePaths } from "xstate/graph";

import { capture } from "../../agent/lib/memory/capture.ts";
import { dream } from "../../agent/lib/memory/dream.ts";
import { recall, stillVisible } from "../../agent/lib/memory/recall.ts";
import { expire, review, reviewProposal, revokeSource } from "../../agent/lib/memory/store.ts";
import type { MemoryRef } from "../../shared/memory.ts";
import { fixture } from "../memory/fixture.ts";
import { memory } from "./memory.ts";

function events(...types: string[]) {
  return types.map((type) => ({ type }));
}

const paths = getSimplePaths(memory, {
  events: events("submit", "approve", "reject", "dispute", "revoke", "expire", "delete", "merge"),
  toState: (state) => state.status === "done",
});
// A simple path cannot revisit verified after a reviewer resolves a dispute.
paths.push(
  ...getPathsFromEvents(memory, events("submit", "approve", "dispute", "resolve", "revoke")),
);

test("review paths cover discarded, rejected, expired, merged and revoked commitments", () => {
  expect(paths).toHaveLength(13);
  expect(new Set(paths.map(({ state }) => state.value))).toEqual(
    new Set(["discarded", "rejected", "expired", "revoked", "merged"]),
  );
});

for (const { steps } of paths) {
  const trace = steps
    .slice(1)
    .map(({ event }) => event.type)
    .join(" → ");
  test("libSQL recall follows " + trace, async () => {
    const { db, subject } = await fixture();
    const member = { ...subject, organizer: false };
    const expiresAt = Date.now() + 86_400_000;
    const input = {
      channel: subject.thread,
      request: "I will run Hack Night in the atrium tomorrow",
      proposedKind: "commitment" as const,
      outcome: "Saved commitment.",
      expiresAt,
    };
    const candidate = await capture(subject, input, db);
    if (!candidate) return panic("Missing commitment candidate");
    const ref = { ...candidate };
    let prepared: MemoryRef | undefined;
    for (const { event, state } of steps) {
      switch (event.type) {
        case "xstate.init":
          break;
        case "submit":
          expect(await reviewProposal(subject, ref, db)).toMatchObject(ref);
          expect(await review(member, ref, "approve", db)).toBe(false);
          expect(await review(subject, { ...ref, revision: ref.revision + 1 }, "approve", db)).toBe(
            false,
          );
          break;
        case "approve":
        case "reject":
        case "dispute":
        case "resolve":
        case "revoke":
          expect(await review(subject, ref, event.type, db)).toBe(true);
          ref.revision++;
          break;
        case "expire":
          expect(await expire(db, expiresAt)).toBe(1);
          ref.revision++;
          break;
        case "delete":
          expect(await revokeSource(subject.source, db)).toBe(1);
          ref.revision++;
          break;
        case "merge": {
          const target = await capture({ ...subject, source: "810000000000000005" }, input, db);
          if (!target) return panic("Missing duplicate candidate");
          expect(
            await dream(
              async () => [{ kind: "merge", sourceIds: [ref.id], targetId: target.id }],
              { daily: true, check: async () => true },
              db,
            ),
          ).toBe(true);
          ref.revision++;
          break;
        }
        default:
          return panic("Unhandled memory event " + event.type);
      }
      if (!state.can({ type: "approve" }))
        expect(await review(subject, ref, "approve", db)).toBe(false);
      const result = await db.execute({
        sql: "SELECT status, revision FROM memories WHERE id = ?",
        args: [ref.id],
      });
      expect(result.rows[0]).toMatchObject({ status: state.value, revision: ref.revision });
      const hits = await recall(subject, "Hack Night", async () => true, db);
      expect(hits.map(({ id }) => id)).toEqual(state.matches("verified") ? [ref.id] : []);
      expect(await recall(member, "Hack Night", async () => true, db)).toEqual([]);
      expect(await recall(subject, "Hack Night", async () => false, db)).toEqual([]);
      // A resolution can restore the fact, but a queued answer used an earlier revision.
      if (prepared)
        expect(await stillVisible(subject, [prepared], async () => true, db)).toBe(false);
      if (state.matches("verified")) {
        prepared = { ...ref };
        expect(await stillVisible(subject, [prepared], async () => true, db)).toBe(true);
        expect(await stillVisible(member, [prepared], async () => true, db)).toBe(false);
      }
    }
  });
}
